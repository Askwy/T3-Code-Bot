// One SQLite writer for a user's environment. Only the scoped view crosses
// the bridge. Project ids are bound to canonical roots at first write.
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fail, fields, fingerprint, identifier, taskHomePath, taskPathStat } from './task-store.mjs'
import { contains, folder, pathKey } from './workspace.mjs'
import { archiveScope, maxPacket } from './archive-wire.mjs'
import { editMemories, encodeMemories, memoryKeyId, parseMemories, validateRoleText } from './role-memory.mjs'

function requireValue(ok, message = '请核对档案操作、范围和字段。') {
  if (!ok) fail('ROLE_ARCHIVE', message)
}
function roleId(id) {
  requireValue(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) &&
    !(id in Object.prototype) && id !== 'prototype' && validateRoleText(id) === id)
  return id
}
function profile(raw) {
  fields(raw, ['id', 'name', 'job', 'soul', 'avatar', 'revision'])
  const name = validateRoleText(raw.name)
  const job = validateRoleText(raw.job)
  requireValue(!/[\r\n]/.test(name + job) && [...name].length <= 32 && [...job].length <= 80)
  requireValue(['bot', 'lan', 'ze', 'orange', 'chen', 'he'].includes(raw.avatar))
  return { id: roleId(raw.id), name, job, avatar: raw.avatar, soul: validateRoleText(raw.soul) }
}
const nameId = name => name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
const blank = () => ({ archiveId: randomUUID(), revision: randomUUID(), roles: [], retired: [], forgotten: {}, shared: {}, projects: {} })
function deletionKey(project, layer, role, name) {
  return fingerprint([layer === 'shared' ? null : project, layer, role, memoryKeyId(name)])
}
const layers = ['project', 'shared']
function notesFor(state, key, layer) {
  requireValue(layers.includes(layer))
  return layer === 'shared' ? state.shared : (state.projects[key] ??= {})
}
function snapshot(state, key) {
  const notes = Object.create(null)
  for (const role of state.roles) {
    const id = roleId(role.id)
    notes[id] = layers.flatMap(scope => parseMemories(notesFor(state, key, scope)[id] ?? '')
      .map(n => ({ ...n, scope })))
  }
  return { archiveId: state.archiveId, sourceScope: key, roles: state.roles, notes, revision: fingerprint([key, state.revision]) }
}
function putRole(state, input) {
  const clean = profile(input)
  requireValue(!state.retired.includes(clean.id), '已移除的角色标识不可复用，请新建角色。')
  requireValue(!state.roles.some(r => r.id !== clean.id && nameId(r.name) === nameId(clean.name)),
    '同名角色的身份不同，请先改名或明确选择目标。')
  const at = state.roles.findIndex(r => r.id === clean.id)
  const next = { ...clean, revision: randomUUID() }
  if (at < 0) state.roles.push(next)
  else state.roles[at] = next
}
function change(state, key, edit) {
  if (edit.kind === 'profile') {
    fields(edit, ['kind', 'profile'])
    putRole(state, edit.profile)
    return
  }
  const id = roleId(edit.id)
  requireValue(state.roles.some(r => r.id === id), '未找到该角色。')
  if (edit.kind === 'remove') {
    fields(edit, ['kind', 'id'])
    requireValue(state.roles.length > 1, '请至少保留一个角色。')
    requireValue(!Object.entries(state.projects).some(([p, docs]) => p !== key && docs[id]),
      '其他项目中仍有该角色的记忆，请先在对应项目中导出并处理。')
    state.retired.push(id)
    state.roles = state.roles.filter(r => r.id !== id)
    delete state.shared[id]
    delete notesFor(state, key, 'project')[id]
    return
  }
  const docs = notesFor(state, key, edit.scope)
  let entries = parseMemories(docs[id] ?? '')
  if (edit.kind === 'note') {
    fields(edit, ['kind', 'id', 'scope', 'change'])
    entries = editMemories(entries, edit.change)
    const marker = deletionKey(key, edit.scope, id, edit.change.key)
    if (edit.change.op === 'forget') state.forgotten[marker] = true
    else delete state.forgotten[marker]
  } else {
    fields(edit, ['kind', 'id', 'scope', 'markdown'])
    requireValue(edit.kind === 'import')
    for (const note of parseMemories(edit.markdown)) {
      requireValue(!state.forgotten[deletionKey(key, edit.scope, id, note.key)],
        '导入内容包含已遗忘的键。如需恢复，请单独添加该条。')
      entries = editMemories(entries, { op: 'remember', ...note })
    }
  }
  const text = encodeMemories(entries)
  if (text) docs[id] = text
  else delete docs[id]
}

// Migration uses a reviewed additive merge. Missing records in the source
// never delete newer records. Differences are individually addressed.
function merge(state, key, data, choices = {}) {
  fields(data, ['roles', 'notes', 'revision', 'archiveId', 'sourceScope'])
  requireValue(data.sourceScope === undefined || data.sourceScope === key, '备份来源与目标项目不匹配。')
  requireValue(data.archiveId === undefined || data.archiveId === state.archiveId, '备份属于另一份档案。')
  requireValue(Array.isArray(data.roles) && data.roles.length && data.notes && !Array.isArray(data.notes))
  const ids = new Set()
  const conflicts = []
  const used = new Set()
  let added = 0, same = 0, skipped = 0
  function resolve(kind, role, layer, before, after) {
    const index = fingerprint([kind, role.id, layer, before, after])
    used.add(index)
    const choice = choices[index]
    if (!choice) conflicts.push({ index, kind, role: role.name, layer, before, after })
    if (choice === 'keep') skipped++
    requireValue(!choice || choice === 'keep' || choice === 'incoming' ||
      (['note','forgotten'].includes(kind) && typeof choice === 'object' && typeof choice.rename === 'string'))
    return choice
  }
  for (const input of data.roles) {
    const role = profile(input)
    const id = role.id
    requireValue(!ids.has(id))
    ids.add(id)
    const existing = state.roles.find(r => r.id === id)
    if (!existing) {
      if (state.retired.includes(id) || state.roles.some(r => nameId(r.name) === nameId(role.name))) {
        const decision = resolve('identity', role, '', null, role)
        requireValue(!decision || decision === 'keep', '身份不匹配，不能自动合并。')
        continue
      }
      putRole(state, role)
      added++
    } else if (fingerprint(profile(existing)) === fingerprint(role)) same++
    else if (resolve('profile', role, '', profile(existing), role) === 'incoming') putRole(state, role)
    const items = data.notes[id] ?? []
    requireValue(Array.isArray(items))
    for (const note of items) {
      fields(note, ['scope','key','text','pinned'])
      requireValue(layers.includes(note.scope))
    }
    for (const layer of layers) {
      const docs = notesFor(state, key, layer)
      const current = parseMemories(docs[id] ?? '')
      const incoming = parseMemories(encodeMemories(items.filter(n => n.scope === layer)
        .map(({ key, text, pinned }) => ({ key, text, pinned }))))
      for (const item of incoming) {
        const at = current.findIndex(n => memoryKeyId(n.key) === memoryKeyId(item.key))
        if (at < 0) {
          const marker = deletionKey(key, layer, id, item.key)
          if (state.forgotten[marker]) {
            const choice = resolve('forgotten', role, layer, null, item)
            if (choice === 'incoming') delete state.forgotten[marker]
            else if (choice?.rename) item.key = choice.rename
            else continue
          }
          requireValue(!state.forgotten[deletionKey(key, layer, id, item.key)])
          current.push(item); added++; continue
        }
        const prior = current[at]
        if (prior.text === item.text && prior.pinned === item.pinned) { same++; continue }
        const pick = resolve('note', role, layer, prior, item)
        if (pick === 'incoming') current[at] = item
        else if (pick?.rename) {
          requireValue(!state.forgotten[deletionKey(key, layer, id, pick.rename)])
          current.push({ ...item, key: pick.rename })
        }
      }
      if (current.length) docs[id] = encodeMemories(current)
    }
  }
  requireValue(Object.keys(data.notes).every(id => ids.has(id)) &&
    Object.keys(choices).every(k => used.has(k)))
  return { added, same, skipped, conflicts }
}

function privateFolder(dir) {
  const parent = path.dirname(dir)
  if (dir !== parent) privateFolder(parent)
  if (!taskPathStat(dir)) {
    try { mkdirSync(dir, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  requireValue(taskPathStat(dir)?.isDirectory())
}

export async function openArchive({ environmentId, projectId, root, home }) {
  identifier(environmentId, '环境')
  identifier(projectId, '项目')
  const user = userInfo()
  const base = taskHomePath(home ?? path.join(user.homedir, '.bot'))
  const project = folder(root)
  const rootKey = pathKey(project)
  const owner = fingerprint([user.username, user.uid, user.homedir, environmentId])
  const key = await archiveScope({ environmentId, projectId, root: project })
  requireValue(base && !contains(project, base), '档案须位于项目目录之外。')
  const dir = path.join(base, 'archives', owner)
  requireValue(!contains(project, dir) && !contains(dir, project))
  privateFolder(dir)
  const file = path.join(dir, 'roles.sqlite')
  for (const tail of ['', '-journal', '-wal', '-shm']) taskPathStat(file + tail, { file: true })
  const db = new DatabaseSync(file, { allowExtension: false, timeout: 5000 })
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
    const v = db.prepare('PRAGMA user_version').get().user_version
    requireValue(v === 0 || v === 1, '档案版本不兼容。')
    db.exec('CREATE TABLE IF NOT EXISTS archive(id INTEGER PRIMARY KEY, body TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS roots(project TEXT PRIMARY KEY, scope TEXT UNIQUE NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS applied(id TEXT PRIMARY KEY, hash TEXT, revision TEXT);' +
      'CREATE TABLE IF NOT EXISTS backups(id TEXT PRIMARY KEY, scope TEXT, body TEXT);PRAGMA user_version=1')
    db.prepare('INSERT OR IGNORE INTO archive VALUES(1,?)').run(JSON.stringify(blank()))
  } catch (e) { db.close(); throw e }
  const projectRef = fingerprint([owner, projectId])
  const read = () => JSON.parse(db.prepare('SELECT body FROM archive WHERE id=1').get().body)
  function perform(msg) {
    requireValue(pathKey(folder(root)) === rootKey, '项目目录已变化。')
    const mapping = db.prepare('SELECT scope FROM roots WHERE project=?').get(projectRef)
    requireValue(!mapping || mapping.scope === key, '项目目录与已登记的位置不一致，已保留旧数据。')
    const state = read()
    if (!state.archiveId) {
      state.archiveId = randomUUID()
      db.prepare('UPDATE archive SET body=? WHERE id=1').run(JSON.stringify(state))
    }
    state.forgotten ??= {}
    const before = snapshot(state, key)
    if (msg.op === 'bind') {
      fields(msg, ['op', 'expectedRevision'])
      requireValue(before.revision === msg.expectedRevision && before.roles.length, '档案已变化，请重新预览。')
      db.prepare('INSERT OR IGNORE INTO roots VALUES(?,?)').run(projectRef, key)
      return before
    }
    if (msg.op === 'read') { fields(msg, ['op']); return before }
    if (msg.op === 'check') { fields(msg, ['op']); return { revision: before.revision } }
    if (msg.op === 'preview') {
      fields(msg, ['op', 'data'])
      return { revision: before.revision, ...merge(state, key, msg.data) }
    }
    fields(msg, msg.op === 'merge' ? ['op','operationId','expectedRevision','data','choices'] :
      ['op','operationId','expectedRevision','edit'])
    requireValue(msg.op === 'merge' || msg.op === 'apply')
    const id = identifier(msg.operationId, '操作号')
    const hash = fingerprint([key, msg])
    const seen = db.prepare('SELECT hash,revision FROM applied WHERE id=?').get(id)
    if (seen) {
      requireValue(seen.hash === hash, '操作号已用于不同的请求。')
      return { ...before, replay: true, appliedRevision: seen.revision }
    }
    requireValue(msg.expectedRevision === before.revision, '档案版本已变化，请刷新并核对差异。')
    if (msg.op === 'merge') {
      const plan = merge(state, key, msg.data, msg.choices)
      requireValue(plan.conflicts.length === 0, '先逐项处理迁移冲突。')
      db.prepare('INSERT INTO backups VALUES(?,?,?)').run(id, key, JSON.stringify(before))
    } else change(state, key, msg.edit)
    requireValue(state.roles.length > 0)
    state.revision = randomUUID()
    const result = snapshot(state, key)
    requireValue(Buffer.byteLength(JSON.stringify(state)) <= maxPacket / 2, '档案过大，请先精简记忆。')
    db.prepare('INSERT OR IGNORE INTO roots VALUES(?,?)').run(projectRef, key)
    db.prepare('UPDATE archive SET body=? WHERE id=1').run(JSON.stringify(state))
    db.prepare('INSERT INTO applied VALUES(?,?,?)').run(id, hash, result.revision)
    return result
  }
  return {
    scope: key,
    run(msg) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const reply = perform(msg)
        db.exec('COMMIT')
        return reply
      } catch (e) { db.exec('ROLLBACK'); throw e }
    },
    backups() { return db.prepare('SELECT id FROM backups WHERE scope=? ORDER BY rowid DESC').all(key) },
    backup(id) {
      const record = db.prepare('SELECT body FROM backups WHERE id=? AND scope=?').get(id, key)
      requireValue(record, '未找到该项目的迁移备份。')
      return JSON.parse(record.body)
    },
    close: () => db.close(),
  }
}
