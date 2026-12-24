import { randomUUID } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { archiveScope, maxPacket } from './archive-wire.mjs'
import { boardTasks, boardText } from './board-view.mjs'
import { write } from './store.mjs'
import { fail, fields, fingerprint, identifier, openTaskHome, sidecar, taskHomePath, taskPathStat } from './task-store.mjs'
import { detect } from './trees.mjs'
import { contains, folder, pathKey } from './workspace.mjs'

const unavailable = '任务记录不可用，请核对项目目录和版本 4 任务库后重连。'
const fileInfo = file => taskPathStat(file, { file: true })
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino

function requireValue(ok, message = unavailable) {
  if (!ok) fail('INVALID_REQUEST', message)
}

function validate(message) {
  fields(message, ['op', 'draft', 'storeId'])
  if (message.op === 'board.read') return fields(message, ['op'])
  requireValue(message.op === 'board.register', '看板仅支持读取和明确登记待办。')
  const { draft } = message
  fields(draft, ['id', 'title', 'detail', 'source'])
  identifier(draft.id, '登记操作号')
  for (const [name, limit] of [['title', 120], ['detail', 2000], ['source', 120]]) {
    const value = draft[name]
    requireValue(typeof value === 'string' && value.length <= limit && value.isWellFormed() &&
      (name !== 'title' || (value.trim() && !/[\r\n]/u.test(value))), '请核对待办的标题、说明和来源。')
    requireValue(boardText(value) === value, '待办包含敏感信息，请先移除路径、凭据或宿主标识。')
  }
  return draft
}

// This file is never attached to state.sqlite. Registration has no route to
// enqueue(), task mutations or the host. The operation ID stays private.
const schema = 'CREATE TABLE registrations (' +
  'scope TEXT NOT NULL, operation TEXT NOT NULL, id TEXT NOT NULL UNIQUE, ' +
  'title TEXT NOT NULL, detail TEXT NOT NULL, source TEXT NOT NULL, updated INTEGER NOT NULL, ' +
  'PRIMARY KEY(scope, operation)) STRICT'

function registered(db, scope, draft) {
  const version = db.prepare('PRAGMA user_version').get().user_version
  const entries = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all()
  if (!version && !entries.length && draft) {
    db.exec(schema + '; PRAGMA user_version=1')
  } else {
    requireValue(version === 1 && entries.length === 1 && entries[0].sql === schema)
  }
  if (!draft) {
    return db.prepare('SELECT id,title,detail,source,updated FROM registrations WHERE scope=?').all(scope)
      .map(row => {
        requireValue(/^[0-9a-f-]{36}$/.test(row.id) && Number.isSafeInteger(row.updated))
        return { id: row.id, title: boardText(row.title), detail: boardText(row.detail),
          source: boardText(row.source), state: 'registered', updated: row.updated, acceptance: 'pending' }
      })
  }
  const operation = fingerprint(draft.id)
  const prior = db.prepare('SELECT id,title,detail,source FROM registrations WHERE scope=? AND operation=?')
    .get(scope, operation)
  if (prior) {
    requireValue(/^[0-9a-f-]{36}$/.test(prior.id))
    if (prior.title !== draft.title || prior.detail !== draft.detail || prior.source !== draft.source) {
      fail('INVALID_REQUEST','此操作号已登记其他内容，请核对原待办。修改后需要重新确认并使用新操作号。',
        { definitelyRejected: true })
    }
    return { id: prior.id }
  }
  const id = randomUUID()
  db.prepare('INSERT INTO registrations VALUES(?,?,?,?,?,?,?)')
    .run(scope, operation, id, draft.title, draft.detail, draft.source, Date.now())
  return { id }
}

function registrationStore(file, scope) {
  // Never silently replace a known operation log after a lost reply.
  let initial = fileInfo(file)
  return draft => {
    const current = fileInfo(file)
    if (initial) requireValue(same(initial, current))
    if (!current) {
      if (!draft) return []
      try { closeSync(openSync(file, 'wx', 0o600)) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    initial ??= fileInfo(file)
    requireValue(initial)
    for (const suffix of ['-journal', '-wal', '-shm']) sidecar(file + suffix)
    const db = new DatabaseSync(file, { readOnly: !draft, timeout: 3500, allowExtension: false })
    try {
      requireValue(same(initial, fileInfo(file)))
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3500')
      if (draft) {
        db.exec('PRAGMA synchronous=FULL')
        return write(db, () => registered(db, scope, draft))
      }
      db.exec('BEGIN')
      return registered(db, scope)
    } finally { db.close() }
  }
}

function projectFor(db, root, identity) {
  const entry = detect(db, root)
  const key = pathKey(root)
  requireValue(!['excluded', 'unknown'].includes(entry.source) && pathKey(entry.projectRoot) === key)
  const project = db.prepare('SELECT tag,root FROM projects WHERE identity=?').get(identity)
  // An empty v4 library can receive a deferred to-do without enrolling the
  // project. Never infer a T3 binding from a terminal record or a folder name.
  if (!project) return null
  requireValue(pathKey(project.root) === key ||
    db.prepare('SELECT 1 FROM locations WHERE project=? AND folder=?').get(project.tag, key))
  return project.tag
}

export async function openBoard({ environmentId, projectId, root, home }) {
  identifier(environmentId, '环境')
  identifier(projectId, '项目')
  const base = taskHomePath(home)
  requireValue(base && typeof root === 'string' && root.trim() && root.isWellFormed())
  const directory = folder(root)
  requireValue(pathKey(directory) === pathKey(root) && !contains(directory, base))
  const initialRoot = taskPathStat(directory)
  const file = path.join(base, 'state.sqlite')
  const initialFile = fileInfo(file)
  requireValue(initialFile)
  // Bind each confirmation to a particular library. Swapping a folder, even
  // at the same path, must not redirect a pending registration to another DB.
  const storeId = fingerprint(['board-v1', pathKey(base), String(initialFile.dev),
    String(initialFile.ino), String(initialFile.birthtimeNs)])
  const identity = JSON.stringify([environmentId, projectId])
  const user = userInfo()
  // Same principal as workspaceContext() at v4 enrollment. Neither the caller
  // nor the request can select an account, a project tag or a file to inspect.
  const userId = fingerprint([user.username, user.uid, user.homedir, identity])
  const scope = await archiveScope({ environmentId, projectId, root: directory })
  const localScope = fingerprint([userId, scope])
  let closed = false
  let boundProject

  function snapshot(action) {
    requireValue(!closed && same(initialRoot, taskPathStat(directory)) && same(initialFile, fileInfo(file)))
    const db = openTaskHome(base, { readOnly: true })
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
      const project = projectFor(db, directory, identity)
      boundProject ??= project
      requireValue(project === boundProject)
      const result = action(db, project)
      db.exec('COMMIT')
      return result
    } finally { db.close() }
  }
  snapshot(() => {})
  const registrations = registrationStore(path.join(base, 'board.sqlite'), localScope)
  return {
    scope,
    run(message) {
      let draft
      try {
        draft = validate(message)
        if (draft) requireValue(message.storeId === storeId, '任务库已变化，请连接原任务库并重新核对。')
      } catch (error) {
        // Only a pre-write rejection is safe to edit. Failed commits, closed
        // connections and ambiguous post-write errors must remain unresolved.
        if (error.code === 'INVALID_REQUEST') error.definitelyRejected = true
        throw error
      }
      try {
        return snapshot((db, project) => {
          const local = registrations(draft)
          if (draft) return { ...local, storeId }
          const tasks = [...local, ...boardTasks(db, { project, root: directory, userId })]
          tasks.sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
          const view = { storeId, tasks, updated: Date.now() }
          requireValue(Buffer.byteLength(JSON.stringify(view)) + 28 <= maxPacket, '看板数据过大，暂时无法完整读取。')
          return view
        })
      } catch (error) {
        if (error.code === 'INVALID_REQUEST') throw error
        fail('INVALID_REQUEST', unavailable)
      }
    },
    close() { closed = true },
  }
}
