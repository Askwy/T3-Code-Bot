import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { types } from 'node:util'
import { taskHomePath, taskPathStat } from './task-store.mjs'
import { hasPrivateText } from './public-text.mjs'

const messages = {
  INVALID_ROLE_NAME: '角色名限 1 到 32 个汉字、英文字母、数字、短横线或下划线，首字符须为字母、数字或汉字，不能使用设备名。',
  INVALID_ROLE_PART: '角色文档范围无效，请核对当前项目。',
  INVALID_ROLE_TEXT: '请使用有效的 UTF-8 文本。角色设定须非空且不超过 16 KiB，记忆不超过 256 KiB。',
  INVALID_ROLE_REVISION: '请提供角色文档上次读取的版本和完整文本。',
  ROLE_NOT_FOUND: '未找到这个角色，请先创建或核对角色目录。',
  ROLE_EXISTS: '该角色已经存在，请使用其他名称或编辑原角色。',
  ROLE_REVISION_CONFLICT: '角色文档已更新，请重新读取后再修改。',
  ROLE_BUSY: '角色文档正被使用，请稍后重试。',
  ROLE_FILE_UNSAFE: '角色路径不安全，请避开链接、设备文件和异常锁文件。',
  ROLE_FILE_INVALID: '角色文档内容、编码或大小无效，请检查原始 Markdown 文件。',
  ROLE_STORE_UNAVAILABLE: '无法访问角色文件，请核对目录、磁盘空间和读写权限。',
}

class RoleError extends Error {
  constructor(code) {
    super(messages[code])
    this.code = code
  }
}
function fail(code) { throw new RoleError(code) }

function checked(home, action) {
  try {
    if (typeof home !== 'string' || /\p{Cc}/u.test(home)) fail('ROLE_FILE_UNSAFE')
    const base = taskHomePath(home)
    if (!base) fail('ROLE_FILE_UNSAFE')
    return action(base)
  } catch (error) {
    if (error instanceof RoleError) throw error
    if (['TASK_HOME_UNSAFE', 'ELOOP', 'ENOTDIR'].includes(error?.code)) fail('ROLE_FILE_UNSAFE')
    if ([5, 6].includes(error?.errcode) || ['EBUSY', 'EAGAIN'].includes(error?.code)) fail('ROLE_BUSY')
    fail('ROLE_STORE_UNAVAILABLE')
  }
}

function validName(name) {
  return typeof name === 'string' && /^[\p{Script=Han}a-zA-Z0-9][\p{Script=Han}a-zA-Z0-9_-]{0,31}$/u.test(name) &&
    name === name.normalize('NFKC') && !hasPrivateText(name) && !/^(con|prn|aux|nul|(?:com|lpt)\d)$/i.test(name)
}

function rolePath(base, name) {
  if (!validName(name)) fail('INVALID_ROLE_NAME')
  return path.join(base, name)
}

function target(dir, part) {
  if (part === 'soul') return path.join(dir, 'SOUL.md')
  if (part === 'shared') return path.join(dir, 'MEMORY.md')
  if (typeof part !== 'string' || !/^[a-f0-9]{64}$/.test(part)) fail('INVALID_ROLE_PART')
  return path.join(dir, 'projects', part, 'MEMORY.md')
}

const fileInfo = file => taskPathStat(file, { file: true })
const same = (left, right) => left && right && left.dev === right.dev && left.ino === right.ino
const limit = part => (part === 'soul' ? 16 : 256) * 1024

// Identical Markdown is not sufficient proof of the version: remembering
// then forgetting can leave the very same bytes. Bind the canonical target
// and profile generation, then distinguish a missing file from a published
// empty one. No revision metadata or deleted text is kept on disk.
function revision(file, profile, info, data) {
  const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].map(String)
  const location = process.platform === 'win32' ? file.toLowerCase() : file
  const version = info ? [...identity(info), String(info.mtimeNs), String(info.ctimeNs)] : null
  return createHash('sha256').update(JSON.stringify([location, identity(profile), version]))
    .update('\0').update(data).digest('hex')
}

function validateText(text, part, code = 'INVALID_ROLE_TEXT') {
  if (typeof text !== 'string' || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text) ||
      Buffer.byteLength(text) > limit(part) || (part === 'soul' && !text.trim())) fail(code)
  return text.replace(/^\ufeff/u, '')
}

// Validate all existing ancestors before creating a missing directory. A
// restricted process may only be able to inspect the first accessible path.
function directory(dir, create = false) {
  const parent = path.dirname(dir)
  if (parent !== dir && (!process.permission || process.permission.has('fs.read', parent)) &&
      !directory(parent, create)) return
  let info = taskPathStat(dir)
  if (!info && create) {
    try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    info = taskPathStat(dir)
  }
  if (info && !info.isDirectory()) fail('ROLE_FILE_UNSAFE')
  return info
}

// Lock only cooperative writers. This is an empty local OS lock, not the data
// store. No SQL schema or text is written. Closing or process exit releases
// the file lock, so a crashed process never needs stale-lock housekeeping.
function exclusive(base, fn) {
  const lock = path.join(base, '.role.lock')
  function verify() {
    const info = fileInfo(lock)
    if ((info && info.size !== 0n) ||
        ['-journal', '-shm', '-wal'].some(suffix => taskPathStat(lock + suffix))) fail('ROLE_FILE_UNSAFE')
    return info
  }
  if (!verify()) {
    try { closeSync(openSync(lock, 'wx', 0o600)) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  const original = verify()
  if (!original) fail('ROLE_FILE_UNSAFE')
  const db = new DatabaseSync(pathToFileURL(lock).href + '?mode=rw', { timeout: 3000 })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
    if (!same(original, verify())) fail('ROLE_FILE_UNSAFE')
    return fn()
  } finally { db.close() }
}

function read(file, name, part, profile) {
  const original = fileInfo(file)
  if (!original) {
    if (part === 'soul' || part === 'shared') fail('ROLE_FILE_INVALID')
    return { name, text: '', revision: revision(file, profile, null, '') }
  }
  if (original.size > BigInt(limit(part))) fail('ROLE_FILE_INVALID')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.nlink > 1n) fail('ROLE_FILE_UNSAFE')
    if (info.nlink === 0n || !same(original, info)) fail('ROLE_BUSY')
    if (info.size > BigInt(limit(part))) fail('ROLE_FILE_INVALID')
    const data = Buffer.alloc(Number(info.size))
    let start = 0
    while (start < data.length) {
      const count = readSync(fd, data, start, data.length - start, start)
      if (!count) fail('ROLE_BUSY')
      start += count
    }
    const after = fstatSync(fd, { bigint: true })
    if (after.size !== info.size || after.mtimeNs !== info.mtimeNs ||
        after.ctimeNs !== info.ctimeNs || !same(after, fileInfo(file))) fail('ROLE_BUSY')
    let text
    try { text = new TextDecoder('utf8', { fatal: true }).decode(data) }
    catch { fail('ROLE_FILE_INVALID') }
    validateText(text, part, 'ROLE_FILE_INVALID')
    return { name, text, revision: revision(file, profile, after, data) }
  } finally { closeSync(fd) }
}

function current(dir, name, part) {
  const file = target(dir, part)
  const profile = directory(dir)
  if (!profile) fail('ROLE_NOT_FOUND')
  if (part !== 'soul' && !fileInfo(path.join(dir, 'SOUL.md'))) fail('ROLE_FILE_INVALID')
  directory(path.dirname(file))
  return read(file, name, part, profile)
}

// Existing personal files are never opened for writing. A failure can leave
// only an unpublished private staging file, never a partly rewritten memory.
function stage(file, text) {
  const fd = openSync(file, 'wx', 0o600)
  try {
    writeFileSync(fd, text, 'utf8')
    // Node's permission model disables fsync even for a permitted file.
    // The private file is still closed in full before the atomic rename.
    if (!process.permission) fsyncSync(fd)
    return fstatSync(fd, { bigint: true })
  } catch (error) {
    const created = fstatSync(fd, { bigint: true })
    if (same(created, fileInfo(file))) unlinkSync(file)
    throw error
  } finally { closeSync(fd) }
}

export function listRoles(home) {
  return checked(home, base => {
    if (!directory(base)) return []
    return readdirSync(base).filter(name => {
      if (!validName(name)) return false
      const dir = rolePath(base, name)
      return taskPathStat(dir)?.isDirectory() && !!fileInfo(path.join(dir, 'SOUL.md'))
    }).sort()
  })
}

export function createRole(home, name, soul) {
  return checked(home, base => {
    const dir = rolePath(base, name)
    soul = validateText(soul, 'soul')
    directory(base, true)
    return exclusive(base, () => {
      if (taskPathStat(dir)) fail('ROLE_EXISTS')
      const temp = mkdtempSync(path.join(base, '.new-'))
      const original = directory(temp)
      const files = new Map()
      try {
        for (const [part, text] of [['soul', soul], ['shared', '']]) {
          const file = target(temp, part)
          files.set(file, stage(file, text))
        }
        if (!same(original, directory(temp)) || [...files].some(([file, info]) => !same(info, fileInfo(file)))) {
          fail('ROLE_FILE_UNSAFE')
        }
        if (taskPathStat(dir)) fail('ROLE_EXISTS')
        renameSync(temp, dir)
        if (!same(original, directory(dir))) fail('ROLE_FILE_UNSAFE')
        return current(dir, name, 'soul')
      } finally {
        if (same(original, directory(temp))) {
          for (const [file, info] of files) if (same(info, fileInfo(file))) unlinkSync(file)
          rmdirSync(temp)
        }
      }
    })
  })
}

export function readRoleFile(home, name, part) {
  return checked(home, base => {
    const dir = rolePath(base, name)
    // Another process can atomically replace an ordinary file between
    // lstat and open. Revalidate the entire path; never bypass link checks.
    for (let attempt = 0; ; attempt++) {
      try { return current(dir, name, part) }
      catch (error) { if (attempt >= 2 || error.code !== 'ROLE_BUSY') throw error }
    }
  })
}

export function writeRoleFile(home, name, part, change) {
  return checked(home, base => {
    const dir = rolePath(base, name)
    const file = target(dir, part)
    if (!change || typeof change !== 'object' || types.isProxy(change) ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(change)) || Reflect.ownKeys(change).length !== 2 ||
        !['text', 'expectedRevision'].every(k => Object.hasOwn(Object.getOwnPropertyDescriptor(change, k) ?? {}, 'value')) ||
        typeof change.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(change.expectedRevision)) {
      fail('INVALID_ROLE_REVISION')
    }
    const { expectedRevision } = change
    const text = validateText(change.text, part)
    function check() {
      const old = current(dir, name, part)
      if (old.revision !== expectedRevision) fail('ROLE_REVISION_CONFLICT')
      return old
    }
    const initial = readRoleFile(base, name, part)
    if (initial.revision !== expectedRevision) fail('ROLE_REVISION_CONFLICT')
    if (initial.text === text) return initial
    return exclusive(base, () => {
      check()
      const parent = path.dirname(file)
      const original = directory(parent, true)
      const temp = path.join(parent, '.write-' + randomUUID())
      const created = stage(temp, text)
      try {
        // Windows may briefly deny replacement while a reader closes its
        // handle. Revalidate both files before each bounded retry.
        for (let retry = 0; ; retry++) {
          if (!same(original, directory(parent)) || !same(created, fileInfo(temp))) fail('ROLE_FILE_UNSAFE')
          check()
          try {
            renameSync(temp, file)
            break
          } catch (error) {
            if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error
            if (retry >= 4) fail('ROLE_BUSY')
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (retry + 1))
          }
        }
        // Final timestamps may be assigned on rename or handle close.
        // Use the same observation as the next process under the writer lock.
        if (!same(created, fileInfo(file))) fail('ROLE_FILE_UNSAFE')
        return current(dir, name, part)
      } finally {
        if (same(original, directory(parent)) && same(created, fileInfo(temp))) unlinkSync(temp)
      }
    })
  })
}
