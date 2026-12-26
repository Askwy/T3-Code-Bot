// One SQLite writer for a user's environment. Only the scoped view crosses
// the bridge. Project ids are bound to canonical roots at first write.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fail, fields, fingerprint, identifier, sidecar, taskHomePath, taskPathStat } from './task-store.mjs'
import { contains, folder, pathKey } from './workspace.mjs'
import { changeKnowledge, checkSharedCapacity, importMetadata, knowledgeView, portableNotes, retireKnowledge } from './knowledge.mjs'
import { archiveScope, maxPacket } from './archive-wire.mjs'
import { importMemories, encodeMemories, memoryKeyId, parseMemories, validateImport, validateRoleText } from './role-memory.mjs'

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
// Clients send a key digest only for their own scope. The service binds it
// again to the verified project, role and layer, never an incoming path.
const digestKey = (scope, id, key) => fingerprint([scope, id, memoryKeyId(key)])
const erasureId = (place, scope, id, digest) =>
  fingerprint(['erased', scope === 'shared' ? null : place, scope, id, digest])
function forgotten(state, place, scope, id, key) {
  return state.forgotten[erasureId(place, scope, id, digestKey(scope, id, key))] ||
    state.forgotten[deletionKey(place, scope, id, key)]
}
const layers = ['project', 'shared']
function notesFor(state, key, layer) {
  requireValue(layers.includes(layer))
  return layer === 'shared' ? state.shared : (state.projects[key] ??= {})
}
function snapshot(state, key, now = Date.now()) {
  for (const role of state.roles) roleId(role.id)
  const notes = knowledgeView(state, key, now, fingerprint)
  const view = { archiveId: state.archiveId, sourceScope: key, roles: state.roles.map(role => ({ ...role })), notes, revision: fingerprint([key, state.revision]) }
  requireValue(Buffer.byteLength(JSON.stringify(view)) <= maxPacket - 2048, '档案视图过大，请减少分享范围。')
  return view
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
    retireKnowledge(state, id)
    state.retired.push(id)
    state.roles = state.roles.filter(r => r.id !== id)
    delete state.shared[id]
    delete notesFor(state, key, 'project')[id]
    return
  }
  if (edit.kind === 'note' || edit.kind === 'knowledge') {
    fields(edit, ['kind', 'id', 'scope', 'change'])
    changeKnowledge(state, key, id, edit.scope, edit.change, edit.kind === 'note', fingerprint)
    const marker = deletionKey(key, edit.scope, id, edit.change.key)
    const digest = digestKey(edit.scope, id, edit.change.key)
    const permanent = erasureId(key, edit.scope, id, digest)
    if (edit.change.op === 'forget') {
      if (edit.kind === 'knowledge') {
        state.forgotten[permanent] = 'permanent'
        return { id, scope: edit.scope, digest }
      }
      state.forgotten[marker] = true
    } else if (edit.change.op === 'remember') {
      delete state.forgotten[marker]
      delete state.forgotten[permanent]
    }
    return
  }
  const docs = notesFor(state, key, edit.scope)
  fields(edit, ['kind', 'id', 'scope', 'markdown'])
  requireValue(edit.kind === 'import')
  const text = importMemories(docs[id] ?? '', edit.markdown, name => {
    requireValue(!forgotten(state, key, edit.scope, id, name),
      '导入内容包含已遗忘的键。如需恢复，请单独添加该条。')
  })
  if (text) docs[id] = text
  else delete docs[id]
}

// A missing record has no effect. An explicit erasure requires its own
// confirmation and an individual decision for every live target.
function mergeErasures(state, key, erasures, originals, resolve, pending) {
  requireValue(Array.isArray(erasures))
  const seen = new Set()
  const removals = []
  // Derive all choices from the pre-migration snapshot. In particular,
  // removing a shared value must not change the other layer's conflict id.
  for (const item of erasures) {
    fields(item, ['scope', 'id', 'digest'])
    const { scope, id, digest } = item
    roleId(id)
    requireValue(layers.includes(scope) && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
    const marker = erasureId(key, scope, id, digest)
    requireValue(!seen.has(marker))
    seen.add(marker)
    const role = state.roles.find(r => r.id === id)
    if (state.forgotten[marker] === 'permanent') continue
    // The source may have retired this role. A marker survives independently
    // of the profile, including when the target has no such role yet.
    const current = originals[id]?.find(n => n.scope === scope && digestKey(scope, id, n.key) === digest)
    if (current) {
      const name = current.key
      const pick = resolve('erasure', role, scope, { key: name, text: '统一档案中有同名记录' },
        { key: name, text: '此客户端已永久遗忘' })
      if (pick !== 'incoming' && pick !== 'mask') continue
      removals.push({ scope, id, name, pick, role: role.name })
    }
    state.forgotten[marker] = 'permanent'
    pending.push(item)
  }
  // Remove accepted deletions before adding new records. Do not serialize
  // or size-check a transient over-limit layer or recipient view.
  for (const { scope, id, name, pick } of removals) {
    const fallback = scope === 'project' && originals[id].find(n => n.scope === 'shared' &&
      memoryKeyId(n.key) === memoryKeyId(name))
    const maskShared = pick === 'mask' || !!fallback?.masked
    if (scope === 'project') {
      const exists = parseMemories(state.shared[id] ?? '').some(n => memoryKeyId(n.key) === memoryKeyId(name))
      changeKnowledge(state, key, id, scope, { op: 'forget', key: name, ...(exists ? { maskShared } : {}) })
    } else changeKnowledge(state, key, id, scope, { op: 'forget', key: name })
    delete state.forgotten[deletionKey(key, scope, id, name)]
  }
  return removals.filter(r => r.scope === 'project')
}

function migrationFallbacks(state, key, projects) {
  if (!projects.length) return []
  for (const { id, name, pick } of projects) {
    if (pick === 'mask' && parseMemories(state.shared[id] ?? '').some(n => memoryKeyId(n.key) === memoryKeyId(name))) {
      importMetadata(state, key, id, { key: name, scope: 'shared', masked: true })
    }
  }
  const finalNotes = knowledgeView(state, key, Date.now(), fingerprint)
  const fallbacks = []
  for (const { id, name, role } of projects) {
    const matches = finalNotes[id].filter(n => memoryKeyId(n.key) === memoryKeyId(name))
    const fallback = matches.find(n => n.scope === 'shared')
    if (!fallback) continue
    const projectRules = matches.filter(n => n.receivedFrom).length
    fallbacks.push({ role, key: name, text: fallback.text, masked: !!fallback.masked, projectRules,
      ...(fallback.meta?.expiresAt ? { expiresAt: fallback.meta.expiresAt } : {}) })
  }
  return fallbacks
}

function merge(state, key, before, data, choices = {}, pending = []) {
  fields(data, ['roles', 'notes', 'revision', 'archiveId', 'sourceScope', 'erasures'])
  const own = portableNotes(before.notes)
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
      (kind === 'erasure' && layer === 'project' && choice === 'mask') ||
      (['note','forgotten'].includes(kind) && typeof choice === 'object' && typeof choice.rename === 'string'))
    return choice
  }
  const removed = data.erasures === undefined ? [] : mergeErasures(state, key, data.erasures, own, resolve, pending)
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
      fields(note, ['scope','key','text','pinned','meta','masked'])
      requireValue(layers.includes(note.scope))
      requireValue(note.masked === undefined || (note.scope === 'shared' && note.masked === true))
      requireValue(note.meta?.recipients === undefined, '迁移不能新授权。请在目标项目单独确认接收角色。')
    }
    for (const layer of layers) {
      const docs = notesFor(state, key, layer)
      const priorEntries = (own[id] ?? []).filter(n => n.scope === layer)
      const current = pending.length ? parseMemories(docs[id] ?? '') :
        priorEntries.map(({ key, text, pinned }) => ({ key, text, pinned }))
      const originals = items.filter(n => n.scope === layer)
      const incoming = validateImport(originals.map(({ key, text, pinned }) => ({ key, text, pinned })))
      // Track the first position just as findIndex did. A renamed conflict
      // can introduce a key that appears later in this same incoming batch.
      const positions = new Map(current.map((n,i) => [memoryKeyId(n.key), i]))
      const priorByKey = new Map(priorEntries.map(n => [memoryKeyId(n.key), n]))
      let dirty = false
      const append = item => {
        const name = memoryKeyId(item.key)
        if (!positions.has(name)) positions.set(name, current.length)
        current.push(item)
        dirty = true
      }
      for (const [offset, item] of incoming.entries()) {
        const original = originals[offset]
        const restore = prior => importMetadata(state, key, id, { ...original, ...item }, prior)
        const normalized = memoryKeyId(item.key)
        const at = positions.get(normalized)
        if (at === undefined) {
          const marker = deletionKey(key, layer, id, item.key)
          if (forgotten(state, key, layer, id, item.key) === 'permanent') {
            const decision = resolve('erased', role, layer, null, { key: item.key, text: '永久遗忘，不从备份恢复' })
            requireValue(!decision || decision === 'keep', '此键已永久遗忘，请跳过旧备份中的条目。')
            continue
          }
          if (state.forgotten[marker]) {
            const choice = resolve('forgotten', role, layer, null, item)
            if (choice === 'incoming') delete state.forgotten[marker]
            else if (choice?.rename) item.key = choice.rename
            else continue
          }
          requireValue(!forgotten(state, key, layer, id, item.key))
          restore()
          append(item); added++; continue
        }
        const prior = priorByKey.get(normalized) ?? current[at]
        if (prior.text === item.text && prior.pinned === item.pinned &&
            ((prior.meta == null && original.meta == null) || fingerprint(prior.meta ?? null) === fingerprint(original.meta ?? null)) &&
            (!data.archiveId || !!prior.masked === !!original.masked)) {
          // Another project may already have migrated this shared body.
          // Add only a stricter local mask. A backup with a changed mask
          // requires a choice, even if the body itself hasn't changed.
          if (original.masked) importMetadata(state, key, id, { key: item.key, scope: layer, masked: true })
          same++
          continue
        }
        const pick = resolve('note', role, layer, prior, { ...original, ...item })
        if (pick === 'incoming') {
          // Treat a replacement as a correction: never transfer access from
          // the original body to the new one without an explicit grant.
          if (!original.meta) changeKnowledge(state, key, id, layer, { ...item, op: 'correct' }, true)
          restore(prior)
          current[at] = item
          dirty = true
        } else if (pick?.rename) {
          requireValue(!forgotten(state, key, layer, id, pick.rename))
          item.key = pick.rename
          restore()
          append(item)
        }
      }
      if (dirty && current.length && !conflicts.length) docs[id] = encodeMemories(current)
    }
  }
  const fallbacks = conflicts.length ? [] : migrationFallbacks(state, key, removed)
  requireValue(Object.keys(data.notes).every(id => ids.has(id)) &&
    Object.keys(choices).every(k => used.has(k)))
  return { added, same, skipped, conflicts, ...(fallbacks.length ? { fallbacks } : {}) }
}

function globalContent(state) {
  const sharedMeta = Object.entries(state.knowledge ?? {}).filter(([address]) => address.startsWith('[null,'))
  return JSON.stringify([state.roles, state.shared, sharedMeta])
}

// The preview and commit validate exactly the same limits. A profile edit,
// including one on a different project, can enlarge every projected view.
function checkedView(state, key, globals) {
  requireValue(Buffer.byteLength(JSON.stringify(state)) <= maxPacket / 2, '档案过大，请先精简记忆。')
  if (globals !== globalContent(state)) checkSharedCapacity(state, key, snapshot)
  return snapshot(state, key)
}

function privateFolder(dir) {
  const parent = path.dirname(dir)
  if (dir !== parent) privateFolder(parent)
  if (!taskPathStat(dir)) {
    try { mkdirSync(dir, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  requireValue(taskPathStat(dir)?.isDirectory())
}

// The guard is separate from restorable role data and stores no text.
// SQLite commits both files together in rollback-journal mode. Restoring
// just an older primary file cannot silently reverse a permanent erasure.
function checkEpoch(db, state) {
  const epoch = db.prepare('SELECT stamp FROM guard.epoch WHERE id=1').get()?.stamp
  requireValue(epoch === state.erasure, '档案与遗忘记录不一致，已暂停读取。请使用当前档案预览合并旧备份。')
}

function eraseBackups(db, state, place, erasures) {
  const affected = new Set(erasures.map(({ scope, id, digest }) => erasureId(place, scope, id, digest)))
  const update = db.prepare('UPDATE backups SET body=? WHERE id=?')
  const includesShared = Number(erasures.some(item => item.scope === 'shared'))
  const rows = db.prepare('SELECT id,scope FROM backups WHERE scope=? OR ?').all(place, includesShared)
  const read = db.prepare('SELECT body FROM backups WHERE id=?')
  for (const row of rows) {
    const backup = JSON.parse(read.get(row.id).body)
    let changed = false
    for (const [id, entries] of Object.entries(backup.notes)) {
      const kept = entries.filter(n => !affected.has(erasureId(row.scope, n.scope, id, digestKey(n.scope, id, n.key))))
      if (kept.length === entries.length) continue
      backup.notes[id] = kept
      changed = true
    }
    if (changed) update.run(JSON.stringify(backup), row.id)
  }
  state.erasure = randomUUID()
  db.prepare('INSERT OR REPLACE INTO guard.epoch VALUES(1,?)').run(state.erasure)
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
  const guard = path.join(dir, 'erasures.sqlite')
  for (const database of [file, guard]) {
    taskPathStat(database, { file: true })
    for (const tail of ['-journal', '-wal', '-shm']) sidecar(database + tail)
  }
  const db = new DatabaseSync(file, { allowExtension: false, timeout: 5000 })
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
    db.prepare('ATTACH DATABASE ? AS guard').run(guard)
    db.exec('PRAGMA secure_delete=ON; PRAGMA guard.synchronous=FULL')
    for (const schema of ['main', 'guard']) {
      requireValue(db.prepare('PRAGMA ' + schema + '.journal_mode').get().journal_mode === 'delete',
        '请使用本机档案的默认日志模式。')
    }
    db.exec('BEGIN IMMEDIATE')
    const version = db.prepare('PRAGMA main.user_version').get().user_version
    requireValue([0, 1, 2].includes(version), '档案版本不兼容。')
    db.exec('CREATE TABLE IF NOT EXISTS guard.epoch(id INTEGER PRIMARY KEY, stamp TEXT NOT NULL)')
    if (version === 0) {
      db.exec('CREATE TABLE IF NOT EXISTS archive(id INTEGER PRIMARY KEY, body TEXT NOT NULL);PRAGMA main.user_version=1')
      db.prepare('INSERT OR IGNORE INTO archive VALUES(1,?)').run(JSON.stringify(blank()))
    }
    db.exec('CREATE TABLE IF NOT EXISTS roots(project TEXT PRIMARY KEY, scope TEXT UNIQUE NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS applied(id TEXT PRIMARY KEY, hash TEXT, revision TEXT);' +
      'CREATE TABLE IF NOT EXISTS backups(id TEXT PRIMARY KEY, scope TEXT, body TEXT)')
    db.exec('COMMIT')
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
    throw e
  }
  const projectRef = fingerprint([owner, projectId])
  // Resolve on each transaction: another 1.4 process may have upgraded a
  // database while this service was already listening on its own port.
  const table = () => {
    const version = db.prepare('PRAGMA main.user_version').get().user_version
    requireValue(version === 1 || version === 2, '档案版本不兼容。')
    return version === 2 ? 'archive_v2' : 'archive'
  }
  const save = state => db.prepare('UPDATE ' + table() + ' SET body=? WHERE id=1').run(JSON.stringify(state))
  let lastCheck
  const read = () => {
    const body = db.prepare('SELECT body FROM ' + table() + ' WHERE id=1').get().body
    const state = JSON.parse(body)
    checkEpoch(db, state)
    return { state, body }
  }
  function perform(msg) {
    requireValue(pathKey(folder(root)) === rootKey, '项目目录已变化。')
    const mapping = db.prepare('SELECT scope FROM roots WHERE project=?').get(projectRef)
    requireValue(!mapping || mapping.scope === key, '项目目录与已登记的位置不一致，已保留旧数据。')
    const { state, body } = read()
    if (!state.archiveId) {
      state.archiveId = randomUUID()
      save(state)
    }
    state.forgotten ??= {}
    if (msg.op === 'check') {
      fields(msg, ['op'])
      // Still read and check both databases under the lock. Reuse only a
      // successful revision for this connection and this exact document.
      // Time moving forward can only remove grants, never enlarge the view.
      const hash = createHash('sha256').update(body, 'utf16le').digest('hex')
      const now = Date.now()
      if (hash !== lastCheck?.hash || now < lastCheck.at) {
        lastCheck = { hash, at: now, revision: snapshot(state, key, now).revision }
      }
      return { revision: lastCheck.revision }
    }
    const before = snapshot(state, key)
    if (msg.op === 'bind') {
      fields(msg, ['op', 'expectedRevision'])
      requireValue(before.revision === msg.expectedRevision && before.roles.length, '档案已变化，请重新预览。')
      db.prepare('INSERT OR IGNORE INTO roots VALUES(?,?)').run(projectRef, key)
      return before
    }
    if (msg.op === 'read') { fields(msg, ['op']); return before }
    if (msg.op === 'preview') {
      fields(msg, ['op', 'data', 'choices'])
      const globals = globalContent(state)
      const pending = []
      const plan = merge(state, key, before, msg.data, msg.choices, pending)
      if (!plan.conflicts.length) {
        if (pending.length) state.erasure = randomUUID()
        checkedView(state, key, globals)
      }
      return { revision: before.revision, ...plan }
    }
    fields(msg, msg.op === 'merge' ? ['op','operationId','expectedRevision','data','choices','confirmErasures'] :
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
    const pending = []
    const globals = globalContent(state)
    if (msg.op === 'merge') {
      requireValue(!msg.data?.erasures?.length || msg.confirmErasures === true, '请确认迁入遗忘标记并清理对应的受管备份。')
      const plan = merge(state, key, before, msg.data, msg.choices, pending)
      requireValue(plan.conflicts.length === 0, '先逐项处理迁移冲突。')
      const backup = { ...before, notes: portableNotes(before.notes) }
      db.prepare('INSERT INTO backups VALUES(?,?,?)').run(id, key, JSON.stringify(backup))
    } else {
      const erasure = change(state, key, msg.edit)
      if (erasure) pending.push(erasure)
    }
    if (pending.length) eraseBackups(db, state, key, pending)
    // A 1.3 connection checks the version only on open. Retire its old
    // table in the same transaction so even an already open writer stops.
    if ((state.knowledge || state.masked || state.erasure) && table() === 'archive') {
      db.exec('ALTER TABLE archive RENAME TO archive_v2; PRAGMA main.user_version=2')
    }
    requireValue(state.roles.length > 0)
    state.revision = randomUUID()
    const result = checkedView(state, key, globals)
    db.prepare('INSERT OR IGNORE INTO roots VALUES(?,?)').run(projectRef, key)
    save(state)
    db.prepare('INSERT INTO applied VALUES(?,?,?)').run(id, hash, result.revision)
    return result
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const reply = fn()
      db.exec('COMMIT')
      return reply
    } catch (e) {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
        if (e instanceof Error) e.definitelyRejected = true
      }
      throw e
    }
  }
  return {
    scope: key,
    run(msg) { return transaction(() => perform(msg)) },
    backups() {
      return transaction(() => {
        perform({ op: 'check' })
        return db.prepare('SELECT id FROM backups WHERE scope=? ORDER BY rowid DESC').all(key)
      })
    },
    backup(id) {
      return transaction(() => {
        perform({ op: 'check' })
        const record = db.prepare('SELECT body FROM backups WHERE id=? AND scope=?').get(id, key)
        requireValue(record, '未找到该项目的迁移备份。')
        return JSON.parse(record.body)
      })
    },
    close: () => db.close(),
  }
}
