import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, linkSync, openSync, readSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { types } from 'node:util'
import { modelText, optionName } from './model-fields.mjs'
import { fingerprint, taskHomePath, taskPathStat } from './task-store.mjs'

const roles = ['lead', 'implement', 'review']
const scopes = ['global', 'project', 'thread']
const appId = 0x424f5450 // BOTP
const schema = `CREATE TABLE preferences (
  binding TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  roles TEXT NOT NULL
) STRICT, WITHOUT ROWID`
const messages = {
  INVALID_PREFERENCE_CONTEXT: '请提供当前用户、环境和项目的有效标识。',
  INVALID_PREFERENCE: '请核对偏好范围、角色、模型、参数及修订号，不要传入凭据或权限。',
  PREFERENCE_THREAD_REQUIRED: '当前没有可绑定的线程，不能保存线程偏好。',
  PREFERENCE_REVISION_CONFLICT: '偏好修订号已变化，请重新读取后再修改。',
  PREFERENCE_HOME_UNSAFE: '请使用已存在的本地数据目录，避开链接和特殊路径。',
  PREFERENCE_STORE_INVALID: '偏好库的类型、版本、结构或内容不符合要求，请核对文件。',
  PREFERENCE_STORE_UNAVAILABLE: '偏好库无法访问，请检查本地权限、文件占用及磁盘空间。',
}

class PreferenceError extends Error {
  constructor(code) {
    super(messages[code])
    this.code = code
  }
}

function fail(code) {
  throw new PreferenceError(code)
}

// Only plain JSON data. Never invoke a getter or toJSON hook.
function record(value, keys) {
  return !!value && typeof value === 'object' && !types.isProxy(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(k => {
      if (typeof k !== 'string' || (keys && !keys.includes(k))) return false
      const field = Object.getOwnPropertyDescriptor(value, k)
      return field.enumerable && Object.hasOwn(field, 'value')
    })
}

function identifier(id, limit = 300) {
  return typeof id === 'string' && id.length > 0 && id.length <= limit &&
    id.trim() === id && id.isWellFormed() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(id)
}

function bindings(context) {
  if (!record(context, ['userId', 'environmentId', 'projectId', 'threadId'])) fail('INVALID_PREFERENCE_CONTEXT')
  const { userId, environmentId, projectId, threadId } = context
  if (![userId, environmentId, projectId].every(id => identifier(id, 4096)) ||
      (threadId != null && !identifier(threadId, 4096))) fail('INVALID_PREFERENCE_CONTEXT')
  const base = [userId, environmentId]
  return {
    global: fingerprint(['global', ...base]),
    project: fingerprint(['project', ...base, projectId]),
    ...(threadId == null ? {} : { thread: fingerprint(['thread', ...base, projectId, threadId]) }),
  }
}

function validRule(rule) {
  if (!record(rule, ['source', 'instanceId', 'model', 'options'])) return false
  if (Object.hasOwn(rule, 'source')) {
    return Object.keys(rule).length === 1 && ['currentThread', 'projectDefault'].includes(rule.source)
  }
  if (!modelText(rule.instanceId) || !modelText(rule.model)) return false
  if (!Object.hasOwn(rule, 'options')) return true
  const options = rule.options
  return record(options) && Object.keys(options).length <= 64 &&
    Object.entries(options).every(([k, v]) => optionName(k) &&
      (typeof v === 'boolean' || modelText(v)))
}

export function validatePreferenceRule(rule) {
  if (!validRule(rule)) fail('INVALID_PREFERENCE')
  return rule
}

function validate(change, keys) {
  if (!record(change, ['scope', 'role', 'rule', 'expectedRevision']) ||
      !scopes.includes(change.scope) || !roles.includes(change.role) ||
      !Number.isSafeInteger(change.expectedRevision) || change.expectedRevision < 0) fail('INVALID_PREFERENCE')
  if (change.rule !== null) validatePreferenceRule(change.rule)
  if (!keys[change.scope]) fail('PREFERENCE_THREAD_REQUIRED')
}

function location(home) {
  const directory = taskHomePath(home)
  if (!directory) fail('PREFERENCE_HOME_UNSAFE')
  for (let dir = directory; ; dir = path.dirname(dir)) {
    if (!taskPathStat(dir)?.isDirectory()) fail('PREFERENCE_HOME_UNSAFE')
    const parent = path.dirname(dir)
    if (parent === dir || (process.permission && !process.permission.has('fs.read', parent))) break
  }
  return path.join(directory, 'bot-preferences.sqlite')
}

// On Windows a committing writer may remove its journal while realpath is
// resolving it. Repeat the complete link check, never accept an unverified file.
function journal(file) {
  for (let retry = 0; ; retry++) {
    try { return taskPathStat(file, { file: true }) } catch (error) {
      if (retry >= 3 || !['TASK_HOME_UNSAFE', 'ENOENT', 'EBUSY', 'EPERM', 'EBADF'].includes(error.code)) throw error
    }
  }
}

function inspect(file) {
  // A foreign WAL can change even on a read-only SQLite open. This database
  // uses rollback journals. Check the header and sidecars before connecting.
  for (const suffix of ['-wal', '-shm']) {
    if (taskPathStat(file + suffix, { file: true })) fail('PREFERENCE_STORE_INVALID')
  }
  const rollback = journal(file + '-journal')
  // Publication briefly gives a new inode two names. Never open a linked file.
  let info
  for (let retry = 0; retry < 4; retry++) {
    info = taskPathStat(file, { file: true, published: true })
    if (!info || info.nlink === 1n) break
  }
  if (info && info.nlink !== 1n) fail('PREFERENCE_HOME_UNSAFE')
  if (rollback && !info) fail('PREFERENCE_STORE_INVALID')
  if (!info) return
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const current = fstatSync(fd, { bigint: true })
    if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1n) fail('PREFERENCE_HOME_UNSAFE')
    const header = Buffer.alloc(100)
    if (readSync(fd, header, 0, 100, 0) !== 100 || header.toString('latin1', 0, 16) !== 'SQLite format 3\0' ||
        header[18] !== 1 || header[19] !== 1 || header.readUInt32BE(60) !== 1 ||
        header.readUInt32BE(68) !== appId) fail('PREFERENCE_STORE_INVALID')
  } finally { closeSync(fd) }
  return info
}

function create(file) {
  // A competing first writer can win. Publish only a complete empty database
  // and let both callers check their revisions in the same SQLite transaction.
  const temp = file + '.' + randomUUID()
  closeSync(openSync(temp, 'wx', 0o600))
  try {
    const db = new DatabaseSync(temp)
    try {
      db.exec('BEGIN; PRAGMA application_id=' + appId + '; PRAGMA user_version=1; ' + schema + '; COMMIT')
    } finally { db.close() }
    try { linkSync(temp, file) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  } finally { unlinkSync(temp) }
}

function empty() {
  return { policies: {}, revisions: { global: 0, project: 0, thread: 0 } }
}

function read(db, keys) {
  const tables = db.prepare('SELECT sql FROM main.sqlite_schema LIMIT 2').all()
  if (tables.length !== 1 || tables[0].sql !== schema ||
      db.prepare('PRAGMA application_id').get().application_id !== appId ||
      db.prepare('PRAGMA user_version').get().user_version !== 1) fail('PREFERENCE_STORE_INVALID')
  const result = empty()
  const get = db.prepare('SELECT revision, roles FROM preferences WHERE binding=?')
  for (const [scope, key] of Object.entries(keys)) {
    const row = get.get(key)
    if (!row) continue
    let rules
    try { rules = JSON.parse(row.roles) } catch { fail('PREFERENCE_STORE_INVALID') }
    if (!Number.isSafeInteger(row.revision) || row.revision < 1 ||
        !record(rules, roles) || !Object.values(rules).every(validRule) ||
        JSON.stringify(rules) !== row.roles) fail('PREFERENCE_STORE_INVALID')
    result.revisions[scope] = row.revision
    if (Object.keys(rules).length) result.policies[scope] = { roles: rules }
  }
  return result
}

function update(db, keys, change, result) {
  const { scope, role, rule, expectedRevision } = change
  if (result.revisions[scope] !== expectedRevision) fail('PREFERENCE_REVISION_CONFLICT')
  if (expectedRevision === Number.MAX_SAFE_INTEGER) fail('PREFERENCE_STORE_INVALID')
  const rules = result.policies[scope]?.roles ?? {}
  if (rule === null) delete rules[role]
  else rules[role] = structuredClone(rule)
  const revision = ++result.revisions[scope]
  db.prepare(`INSERT INTO preferences(binding, revision, roles) VALUES (?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET revision=excluded.revision, roles=excluded.roles`)
    .run(keys[scope], revision, JSON.stringify(rules))
  if (Object.keys(rules).length) result.policies[scope] = { roles: rules }
  else delete result.policies[scope]
}

function store(home, context, change, writing) {
  try {
    const keys = bindings(context)
    if (writing) validate(change, keys)
    const file = location(home)
    let info = inspect(file)
    if (!info) {
      if (!writing) return empty()
      if (change.expectedRevision !== 0) fail('PREFERENCE_REVISION_CONFLICT')
      create(file)
      info = inspect(file)
      if (!info) fail('PREFERENCE_STORE_UNAVAILABLE')
    }
    const url = pathToFileURL(file).href + (writing ? '?mode=rw' : '?mode=ro')
    const db = new DatabaseSync(url, { readOnly: !writing, timeout: 10000 })
    try {
      const current = taskPathStat(file, { file: true })
      if (current?.dev !== info.dev || current.ino !== info.ino) fail('PREFERENCE_HOME_UNSAFE')
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=10000')
      db.exec(writing ? 'BEGIN IMMEDIATE' : 'BEGIN')
      const result = read(db, keys)
      if (writing) update(db, keys, change, result)
      db.exec('COMMIT')
      return result
    } finally { db.close() } // SQLite rolls back an unfinished transaction.
  } catch (error) {
    if (error instanceof PreferenceError) throw error
    if (error?.code === 'TASK_HOME_UNSAFE') fail('PREFERENCE_HOME_UNSAFE')
    if ([11, 26].includes(error?.errcode)) fail('PREFERENCE_STORE_INVALID')
    fail('PREFERENCE_STORE_UNAVAILABLE')
  }
}

export function readPreferences(home, context) {
  return store(home, context, undefined, false)
}

export function writePreference(home, context, change) {
  return store(home, context, change, true)
}
