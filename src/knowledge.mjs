// One projection for the client and the bound archive. The editable body is
// still the owner's Markdown. Grants point at that body, never at a copy.
import { editMemories, encodeMemories, memoryKeyId, parseMemories, prepareRanking, rankMemories, validateRoleText } from './role-memory.mjs'

function requireValue(condition, message = '请核对知识条目的类型、来源、范围与确认选项。') {
  if (!condition) throw Object.assign(new Error(message), { code: 'ROLE_KNOWLEDGE' })
}
function fields(value, allowed) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(k => allowed.includes(k) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), 'value')))
}
function line(raw, size) {
  const text = validateRoleText(raw)
  requireValue(!text.includes('\n') && [...text].length <= size, '请缩短来源、版本或更正原因，并使用单行文字。')
  return text
}
function time(value) {
  requireValue(typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value,
    '请使用有效的日期和时间。')
  return value
}
const layers = ['project', 'shared']
const kinds = ['preference', 'knowledge', 'decision', 'experience']
const userFields = ['kind', 'source', 'version', 'expiresAt', 'reviewed', 'recipients']
const storedFields = [...userFields, 'confirmedAt', 'confirmedBy', 'history']
const sameKey = (a, b) => memoryKeyId(a) === memoryKeyId(b)
const active = (note, now) => !note.masked && (!note.meta?.expiresAt || Date.parse(note.meta.expiresAt) > now)
const address = (place, owner, scope, name) => JSON.stringify([scope === 'shared' ? null : place, owner, memoryKeyId(name)])
const plain = ({ key, text, pinned }) => ({ key, text, pinned })

function metadata(raw, scope, id, roles, stored = false) {
  fields(raw, stored ? storedFields : userFields)
  const { kind } = raw
  requireValue(kinds.includes(kind) && layers.includes(scope))
  const result = { kind, source: line(raw.source, 160) }
  if (raw.version !== undefined) result.version = line(raw.version, 60)
  if (kind === 'knowledge') requireValue(result.version, '请注明来源文件和适用版本。')
  if (raw.expiresAt !== undefined) result.expiresAt = time(raw.expiresAt)
  if (raw.reviewed !== undefined) {
    requireValue(typeof raw.reviewed === 'boolean')
    if (raw.reviewed) { requireValue(kind === 'experience'); result.reviewed = true }
  }
  if (scope === 'shared') requireValue(kind === 'preference' || result.reviewed,
    '跨项目仅限同一角色的偏好或已复核、去除项目细节的经验。')
  if (raw.recipients !== undefined) {
    const list = raw.recipients
    requireValue(Array.isArray(list) && list.length <= 32 && new Set(list).size === list.length)
    if (list.length) {
      requireValue(scope === 'project' && (kind === 'knowledge' || kind === 'decision' || result.reviewed),
        '仅可将本项目的知识、决策或已复核的经验分享给指定角色。')
      requireValue(Array.from(list).every(r => r !== id && roles.some(person => person.id === r)),
        '接收角色已变更，请重新选择。')
      result.recipients = [...list]
    }
  }
  if (stored) {
    result.confirmedAt = time(raw.confirmedAt)
    result.confirmedBy = line(raw.confirmedBy, 32)
    if (raw.history !== undefined) {
      requireValue(Array.isArray(raw.history))
      result.history = raw.history.map(h => {
        fields(h, ['text', 'reason', 'endedAt'])
        const text = editMemories([], { op: 'remember', key: '旧值', text: h.text })[0].text
        return { text, reason: line(h.reason, 160), endedAt: time(h.endedAt) }
      })
    }
  }
  return result
}

function mask(state, place, owner, name, on) {
  const key = address(place, owner, 'project', name)
  if (on) (state.masked ??= {})[key] = true
  else if (state.masked) delete state.masked[key]
}

function removeMasks(state, id, key) {
  for (const name of Object.keys(state.masked ?? {})) {
    const [, owner, normalized] = JSON.parse(name)
    if (owner === id && (key === undefined || memoryKeyId(key) === normalized)) delete state.masked[name]
  }
}

export function retireKnowledge(state, id) {
  removeMasks(state, id)
  for (const [name, meta] of Object.entries(state.knowledge ?? {})) {
    const [, owner] = JSON.parse(name)
    if (owner === id) delete state.knowledge[name]
    else if (meta.recipients?.includes(id)) meta.recipients = meta.recipients.filter(r => r !== id)
  }
}

// The host supplies the project binding, never a project title from a note.
// A read-only recipient sees neither the author's history nor other recipients.
export function knowledgeView(state, place, now = Date.now(), digest) {
  const notes = Object.create(null)
  const grants = []
  for (const { id } of state.roles) {
    notes[id] = []
    for (const scope of layers) {
      const docs = scope === 'shared' ? state.shared : state.projects[place]
      for (const item of parseMemories(docs?.[id] ?? '')) {
        const record = state.knowledge?.[address(place, id, scope, item.key)]
        const note = { ...item, scope }
        if (record !== undefined) {
          const { approvedBody, ...stored } = record
          note.meta = metadata(stored, scope, id, state.roles, true)
          if (digest && note.meta.recipients && approvedBody !== digest([place, id, memoryKeyId(item.key), item.text])) {
            delete note.meta.recipients
          }
        }
        if (scope === 'shared' && state.masked?.[address(place, id, 'project', item.key)]) note.masked = true
        notes[id].push(note)
        if (note.meta?.recipients && active(note, now)) {
          const { history, recipients, ...visible } = note.meta
          grants.push({ recipients, value: { ...note, receivedFrom: id, meta: visible } })
        }
      }
    }
  }
  for (const { recipients, value } of grants) for (const recipient of recipients) {
    requireValue(notes[recipient].length < 1000, '接收角色的可用资料过多，请减少分享范围。')
    notes[recipient].push(value)
  }
  return notes
}

// A shared write is also a write to the visible set of every other project.
// Validate it while the caller can still roll back the entire operation.
export function checkSharedCapacity(state, place, check = knowledgeView) {
  for (const other of Object.keys(state.projects)) if (other !== place) check(state, other)
}

// Migration, backups and Markdown exports must never create an independent
// writable copy of another role's grant, or grant access on import.
export function portableNotes(notes) {
  return Object.fromEntries(Object.entries(notes).map(([id, rows]) => [id, rows.filter(row => !row.receivedFrom)
    .map(row => {
      if (!row.meta) return row
      const { recipients, ...meta } = row.meta
      return { ...row, meta }
    })]))
}

export function importMetadata(state, place, id, note, prior) {
  const key = address(place, id, note.scope, note.key)
  if (note.masked !== undefined) {
    requireValue(note.scope === 'shared' && note.masked === true)
    mask(state, place, id, note.key, true)
  } else if (prior && note.scope === 'shared') {
    mask(state, place, id, note.key, false)
  }
  if (note.meta !== undefined) {
    const meta = metadata(note.meta, note.scope, id, state.roles, true)
    requireValue(!meta.recipients, '迁移不能新授权。请在目标项目单独确认接收角色。')
    if (prior) {
      const history = [...(prior.meta?.history ?? []), ...(meta.history ?? [])]
      if (prior.text !== note.text) {
        history.push({ text: prior.text, reason: '用户确认采用迁入项', endedAt: new Date().toISOString() })
      }
      if (history.length) meta.history = [...new Map(history.map(h => [JSON.stringify(h), h])).values()]
    }
    state.knowledge ??= {}
    state.knowledge[key] = meta
  }
}

// Called on an uncommitted state, after the owner's revision has been checked.
// Legacy operations have no authority to add recipients or reuse a grant on
// a changed body. A pin-only change leaves both provenance and grants intact.
export function changeKnowledge(state, place, id, scope, change, legacy = false, digest) {
  requireValue(layers.includes(scope) && state.roles.some(role => role.id === id))
  fields(change, legacy ? ['op', 'key', 'text', 'pinned', 'maskShared'] :
    ['op', 'key', 'text', 'pinned', 'meta', 'reason', 'maskShared', 'confirmShared', 'confirmRecipients'])
  const { op, key } = change
  const index = address(place, id, scope, key)
  const docs = scope === 'shared' ? state.shared : (state.projects[place] ??= {})
  const entries = parseMemories(docs[id] ?? '')
  const before = entries.find(entry => sameKey(entry.key, key))
  const prior = state.knowledge?.[index]
  if (op === 'unmask') {
    fields(change, ['op', 'key'])
    requireValue(!legacy && scope === 'shared' && before && state.masked?.[address(place, id, 'project', key)],
      '没有可解除的屏蔽。')
    mask(state, place, id, key, false)
    return
  }
  const next = editMemories(entries, { op, key, text: change.text, pinned: change.pinned })
  if (op === 'forget') {
    fields(change, ['op', 'key', 'maskShared'])
    if (scope === 'project') {
      const fallback = parseMemories(state.shared[id] ?? '').find(n => sameKey(n.key, key))
      if (fallback && (!legacy || prior || state.masked?.[index])) requireValue(typeof change.maskShared === 'boolean',
        '请先核对同名跨项目记忆，选择重新使用或继续屏蔽。')
      requireValue(change.maskShared === undefined || (typeof change.maskShared === 'boolean' && (!change.maskShared || fallback)))
      mask(state, place, id, key, change.maskShared === true)
    } else {
      requireValue(change.maskShared === undefined)
      removeMasks(state, id, key)
    }
    if (state.knowledge) delete state.knowledge[index]
  } else {
    requireValue(change.maskShared === undefined)
    const entry = next.find(item => sameKey(item.key, key))
    const pinOnly = op === 'correct' && before.text === entry.text && change.meta === undefined
    if (pinOnly) fields(change, ['op', 'key', 'text', 'pinned'])
    else if (!legacy || prior) {
      requireValue(op === 'correct' || !before, '已有同名记忆，须明确确认替代或合并。')
      const now = new Date().toISOString()
      let meta
      if (legacy) {
        requireValue(scope !== 'shared' || prior.kind !== 'experience', '请在面板复核改动后的经验再共享。')
        const { recipients, reviewed, approvedBody, ...unchanged } = prior
        meta = unchanged
      } else {
        meta = metadata(change.meta, scope, id, state.roles)
        requireValue(!meta.expiresAt || meta.expiresAt > now, '有效期应晚于当前时间。')
        for (const flag of ['confirmShared', 'confirmRecipients']) {
          requireValue(change[flag] === undefined || typeof change[flag] === 'boolean')
        }
        requireValue((scope === 'shared') === (change.confirmShared === true),
          '请单独确认同一角色跨项目使用。')
        requireValue(!!meta.recipients === (change.confirmRecipients === true),
          '请单独确认本项目的接收角色。')
      }
      const history = prior?.history ? [...prior.history] : []
      if (before && before.text !== entry.text) {
        history.push({ text: before.text, reason: line(change.reason ?? '用户确认更正', 160), endedAt: now })
      } else if (change.reason !== undefined) line(change.reason, 160)
      if (meta.recipients && digest) meta.approvedBody = digest([place, id, memoryKeyId(entry.key), entry.text])
      state.knowledge ??= {}
      state.knowledge[index] = { ...meta, confirmedAt: now, confirmedBy: '本机用户',
        ...(history.length ? { history } : {}) }
    }
  }
  const text = encodeMemories(next)
  if (text) docs[id] = text
  else delete docs[id]
}

function groupNotes(notes, now) {
  const groups = new Map()
  const activeNotes = notes.filter(n => active(n, now))
  for (const scope of layers) for (const note of activeNotes) {
    if (note.scope !== scope) continue
    const key = memoryKeyId(note.key)
    const list = groups.get(key)
    if (!list) groups.set(key, [note])
    else if (scope === 'project' && !list.some(item => item.text === note.text)) list.push(note)
  }
  return groups
}

// Scope this work to the mounted room. A one-shot selection or manual
// conflict resolution always follows the fresh path. Never cache decisions.
export function prepareRecall(notes) {
  let stamp, search, since, until
  function valid(now) {
    if (!stamp || now < since || now >= until || notes.length !== stamp.length) return false
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i], s = stamp[i]
      if (n !== s.note || n.masked !== s.masked || n.meta?.expiresAt !== s.expiry || n.scope !== s.scope ||
          (s.active && (n.key !== s.key || n.text !== s.text || n.pinned !== s.pinned))) return false
    }
    return true
  }
  function rebuild(now) {
    stamp = search = undefined
    const groups = groupNotes(notes, now)
    const visible = new Map()
    const alternatives = []
    for (const [key, list] of groups) {
      if (list.length > 1) alternatives.push({ key, list })
      else visible.set(list[0].key.trim(), list[0])
    }
    const rank = prepareRanking([...visible.values()].map(plain), alternatives.map(({ list }) => list.map(plain)))
    since = now
    until = Infinity
    stamp = notes.map(note => {
      const expiry = note.meta?.expiresAt
      const isActive = active(note, now)
      if (isActive && expiry) until = Math.min(until, Date.parse(expiry))
      return { note, expiry, scope: note.scope, masked: note.masked, active: isActive, ...(isActive && plain(note)) }
    })
    search = query => {
      const ranked = rank(query)
      const conflicts = (ranked.matchedGroups ?? []).map(i => {
        const { key, list } = alternatives[i]
        return { key, choices: list.slice() }
      })
      return projectRanking(visible, ranked, [], conflicts, 0)
    }
  }
  return (query = '') => {
    const now = Date.now()
    if (!valid(now)) rebuild(now)
    return search(query)
  }
}

function projectRanking(visible, result, hits, conflicts, omitted) {
  // Groups have already been resolved by normalized id. Ranking returns the
  // exact trimmed spelling from the selected record; never re-resolve aliases.
  for (const { entry, reason } of result.hits) hits.push({ note: visible.get(entry.key), reason })
  return { hits, conflicts, omitted: result.omitted + omitted }
}

// For sends, always check the current view and current authorization.
export function recallPlan(notes, query = '', options = {}) {
  const { choices = {}, once, limit = 8, budget = 1800, matchesOnly = false, now = Date.now() } = options
  const groups = groupNotes(notes, now)
  const hits = []
  const conflicts = []
  let remaining = budget, omitted = 0
  function select(note, reason, temporary = false) {
    const [valid] = editMemories([], { op: 'remember', ...plain(note) })
    const cost = [...valid.key].length + [...valid.text].length
    if (cost <= remaining && hits.length < limit) {
      hits.push({ note, reason, ...(temporary && { once: true }) })
      remaining -= cost
    } else omitted++
  }
  if (once && active(once, now)) {
    groups.delete(memoryKeyId(once.key))
    select(once, '用户指定，仅本次使用', true)
  }
  const visible = new Map()
  for (const [key, list] of groups) {
    let note = list[0]
    const chosen = Object.hasOwn(choices, key) && note.scope === 'project'
    if (list.length > 1 || chosen) {
      note = chosen && list.find(n => (n.receivedFrom ?? '') === choices[key])
      if (note) {
        // Choosing the alternative is meaningful even if the query matched
        // only the original body. Reserve its place before keyword ranking.
        const matched = rankMemories([plain(note)], query, { matchesOnly: true }).hits[0]
        select(note, '用户选择的同名规则' + (matched ? '，' + matched.reason : ''))
      } else {
        if (list.some(n => rankMemories([plain(n)], query, { matchesOnly }).hits.length)) {
          conflicts.push({ key, choices: list })
        }
      }
      continue
    }
    visible.set(note.key.trim(), note)
  }
  const result = rankMemories([...visible.values()].map(plain), query,
    { limit: limit - hits.length, budget: remaining, matchesOnly })
  return projectRanking(visible, result, hits, conflicts, omitted)
}
