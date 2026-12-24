import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { installAttempts } from './attempts.mjs'
import { installDecisions } from './decisions.mjs'
import { installEvidence } from './evidence.mjs'
import { openStore } from './store.mjs'

function createTaskTables(db) {
  db.exec(`
    CREATE TABLE bot_requests (
      request TEXT PRIMARY KEY REFERENCES requests(id),
      user_id TEXT NOT NULL, root TEXT NOT NULL,
      criteria TEXT NOT NULL, paths TEXT NOT NULL, created TEXT NOT NULL
    ) STRICT;
    CREATE TABLE bot_operations (
      request TEXT NOT NULL REFERENCES bot_requests(request),
      operation_id TEXT NOT NULL, owner TEXT NOT NULL,
      operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
      receipt TEXT NOT NULL, revision INTEGER NOT NULL,
      created TEXT NOT NULL, PRIMARY KEY (request, operation_id)
    ) STRICT;
  `)
  installAttempts(db)
  installDecisions(db)
  installEvidence(db)
}

// SQLite identifiers are case-insensitive. Reserve the literal bot_ prefix
// across every object type, including triggers and indexes on legacy tables.
export function hasTaskObjects(db) {
  return Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE substr(name,1,4)='bot_' COLLATE NOCASE LIMIT 1").get())
}

function definitions(db) {
  return db.prepare('SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name').all()
}

let reference
function incomplete() {
  fail('TASK_STORE_INCOMPLETE', '任务库结构不完整或与当前版本不符，请先核对副本。')
}

export function verifyTaskSchema(db) {
  // Derive the contract from the actual installers once. SQLite's stored DDL
  // also captures CHECKs, partial index predicates, STRICT and foreign keys.
  if (!reference) {
    const clean = openStore(':memory:')
    try {
      createTaskTables(clean)
      const rows = definitions(clean)
      reference = { rows, tables: new Set(rows.map(r => r.tbl_name)) }
    } finally { clean.close() }
  }
  const actual = definitions(db).filter(r => reference.tables.has(r.tbl_name.toLowerCase()) || /^bot_/i.test(r.name))
  if (!isDeepStrictEqual(actual, reference.rows)) incomplete()
}

// Schema 4 is opt-in. Neither the normal CLI nor the preview path migrates a database.
export function installTaskSchema(db) {
  if (!db.isTransaction) throw new Error('任务表必须在迁移事务中创建。')
  if (hasTaskObjects(db)) fail('TASK_INSTALL_FAILED', '旧库已含任务对象，请先核对来源。')
  createTaskTables(db)
  verifyTaskSchema(db)
}

export function fail(code, message, details = {}) {
  throw Object.assign(new Error(message), { code, ...details })
}

function unsafePath() {
  fail('TASK_HOME_UNSAFE', '数据路径不安全，请避开链接、重解析点和特殊路径。')
}

export function taskHomePath(value) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() ||
      value === ':memory:' || value.includes('\0')) return
  const name = path.resolve(value)
  const root = path.parse(name).root
  if (root === name) return
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(name) ||
    name.slice(root.length).split(path.sep).some(part => /[. ]$|[<>:"|?*\x00-\x1f]/.test(part) ||
      /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i.test(part.split('.')[0].trim())))) {
    unsafePath()
  }
  return name
}

// lstat each component before canonicalization. A missing sidecar is fine,
// but a dangling link must never be treated as a missing file.
const stat = name => lstatSync(name, { bigint: true, throwIfNoEntry: false })
export function taskPathStat(name, { file = false, published = false } = {}) {
  const info = stat(name)
  if (info) {
    if (info.isSymbolicLink() || (file && (!info.isFile() ||
      (info.nlink !== 1n && !(published && info.nlink === 2n))))) unsafePath()
    if (path.relative(realpathSync.native(name), name) !== '') unsafePath()
  }
  return info
}

// The last writer may unlink a sidecar while Windows is resolving its name
// or while we still hold a read handle (nlink=0). Only retry that specific
// race. Each new entry must independently pass the full link/path checks.
export function sidecar(name, inspect) {
  for (let attempt = 0; ; attempt++) {
    const before = stat(name)
    if (!before) return
    if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1n) unsafePath()
    try {
      const info = taskPathStat(name, { file: true })
      if (info && inspect) inspect(name, info)
      return info
    } catch (error) {
      if (attempt >= 3 || !['TASK_HOME_UNSAFE', 'ENOENT', 'EPERM', 'EBUSY', 'EBADF'].includes(error.code)) throw error
      const after = stat(name)
      if (after && after.dev === before.dev && after.ino === before.ino &&
          before.nlink !== 0n && after.nlink !== 0n) throw error
    }
  }
}

function required() {
  fail('TASK_STORE_REQUIRED', '该目录不是版本 4 任务库。请使用 init 新建或 migrate 复制旧库。')
}

function checkDirectory(name) {
  const parent = path.dirname(name)
  // A permission-scoped child may read only its task subtree. The first
  // accessible component still has to match its full canonical path.
  if (name !== parent && (!process.permission || process.permission.has('fs.read', parent))) checkDirectory(parent)
  if (!taskPathStat(name)?.isDirectory()) required()
}

function checkFiles(file, header) {
  checkDirectory(path.dirname(file))
  const main = taskPathStat(file, { file: true })
  if (!main) required()
  sidecar(file + '-wal', header && ((name, info) => checkWal(name, info, header)))
  sidecar(file + '-shm')
  if (sidecar(file + '-journal')?.size) unsafePath()
  return main
}

function sameFile(info, main) {
  if (!info.isFile() || info.nlink !== 1n || info.dev !== main.dev || info.ino !== main.ino) unsafePath()
}

function inspectFile(file, expected, inspect) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd, { bigint: true })
    sameFile(info, expected)
    return inspect(fd, info)
  } finally { closeSync(fd) }
}

function checkHeader(file, main) {
  // Even SQLite readOnly can update a WAL index. Only init/migrate publishes
  // a checkpointed v4 main file, so inspect it before any SQLite connection.
  return inspectFile(file, main, (fd, info) => {
    const header = Buffer.alloc(100)
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString('latin1', 0, 16) !== 'SQLite format 3\0' || header.readUInt32BE(60) !== 4) required()
    const encoded = header.readUInt16BE(16)
    const page = encoded === 1 ? 65536 : encoded
    if (page < 512 || (page & (page - 1)) || info.size % BigInt(page) !== 0n) required()
    return { page, schema: header.readUInt32BE(40) }
  })
}

// A downgraded user_version or damaged schema can exist only in the WAL.
// Task writes never change the schema cookie. Check the latest committed
// page-one header without mapping SHM. SQLite still owns recovery and data.
function checkWal(file, wal, { page, schema }) {
  if (!wal?.size) return
  inspectFile(file, wal, (fd, info) => {
    const header = Buffer.alloc(32)
    if (!info.size) return
    if (readSync(fd, header, 0, 32, 0) !== 32 ||
      ![0x377f0682, 0x377f0683].includes(header.readUInt32BE(0)) || header.readUInt32BE(8) !== page) incomplete()
    const salts = header.subarray(16, 24)
    const frame = Buffer.alloc(24 + 64)
    let pending, committed
    const stride = 24 + page
    for (let pos = 32; pos + stride <= Number(info.size); pos += stride) {
      if (readSync(fd, frame, 0, frame.length, pos) !== frame.length ||
        !frame.subarray(8, 16).equals(salts)) break // truncated or recycled WAL tail
      if (frame.readUInt32BE(0) === 1) {
        pending = { version: frame.readUInt32BE(24 + 60), schema: frame.readUInt32BE(24 + 40) }
      }
      if (frame.readUInt32BE(4)) committed = pending
    }
    if (committed && committed.version !== 4) required()
    if (committed && committed.schema !== schema) incomplete()
  })
}

function verifyVersion(db) {
  if (db.prepare('PRAGMA main.user_version').get().user_version !== 4) required()
  verifyTaskSchema(db)
}

// Diagnostic callers stop here so a check cannot create SQLite WAL/SHM files.
// The immutable probe checks the schema, never the contents of tasks.
export function probeTaskHome(home) {
  const name = taskHomePath(home)
  if (!name) required()
  const file = path.join(name, 'state.sqlite')
  const main = checkFiles(file)
  // Reject an incomplete main schema without creating sidecars or recovering
  // a WAL. Never serve requests from this probe: the real connection must see
  // committed WAL records, including receipts left behind by a crashed writer.
  const url = pathToFileURL(file).href
  for (let attempt = 0; ; attempt++) {
    const header = checkHeader(file, main)
    const probe = new DatabaseSync(url + '?immutable=1', { readOnly: true })
    try {
      verifyVersion(probe)
    } catch (error) {
      // A checkpoint can span this lock-free probe. Retry SQLITE_CORRUPT
      // briefly on the same main file, but never accept an invalid schema.
      if (error.errcode !== 11 || attempt >= 2) throw error
      sameFile(checkFiles(file), main)
      continue
    } finally { probe.close() }
    sameFile(checkFiles(file, header), main)
    break
  }
  return url
}

export function openTaskHome(home, { readOnly = false } = {}) {
  const url = probeTaskHome(home)
  const db = new DatabaseSync(url + (readOnly ? '?mode=ro' : '?mode=rw'), { readOnly, timeout: 10000 })
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;')
    verifyVersion(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key => !names.includes(key))) {
    fail('INVALID_REQUEST', '请求含未知字段或输入不是对象，请核对接口。')
  }
}

export function identifier(value, label) {
  if (typeof value !== 'string' || !value || value.length > 300 || value.trim() !== value ||
      !value.isWellFormed() || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)) {
    fail('INVALID_REQUEST', label + '须为不超过 300 个字符的单行标识。')
  }
  return value
}

// Canonical JSON makes retries independent of property order and whitespace.
// Reject values JSON would otherwise silently discard or normalize.
function stable(value, depth = 0) {
  if (depth > 12) fail('INVALID_REQUEST', '输入嵌套过深。')
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value
  if (typeof value === 'string' && value.isWellFormed()) return value
  if (Array.isArray(value)) return value.map(v => stable(v, depth + 1))
  if (value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.keys(value).sort().map(k => {
      if (!k.isWellFormed() || ['__proto__', 'constructor', 'prototype'].includes(k)) {
        fail('INVALID_REQUEST', '字段名不合法。')
      }
      return [k, stable(value[k], depth + 1)]
    }))
  }
  fail('INVALID_REQUEST', '请提供有效的 JSON 数据。')
}

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

export function receipt(db, row, message, hash) {
  const prior = db.prepare('SELECT * FROM bot_operations WHERE request=? AND operation_id=?')
    .get(row.id, message.operationId)
  if (!prior) return null
  if (prior.owner !== row.owner || prior.fingerprint !== hash || prior.operation !== message.op) {
    fail('OPERATION_CONFLICT', '同一操作标识已用于其他内容或主控。请核对原操作。')
  }
  return { ...JSON.parse(prior.receipt), reused: true, mayDispatch: false, appliedRevision: prior.revision }
}

export function remember(db, row, message, hash, result) {
  // Even a lost reply after commit must not make a second dispatcher eligible.
  const safe = { ...result, mayDispatch: false }
  db.prepare(`INSERT INTO bot_operations
    (request,operation_id,owner,operation,fingerprint,receipt,revision,created) VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.id, message.operationId, row.owner, message.op, hash, JSON.stringify(safe), row.revision, new Date().toISOString())
}
