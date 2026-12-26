import { isProxy } from 'node:util/types'
import { panelText } from './panel-task.mjs'

// The host describes a thread, not an attempt's actual model or outcome.
// Keep observations separate from the immutable task/evidence projection.
const states = new Set(['preparing', 'queued', 'starting', 'running', 'waiting',
  'completed', 'idle', 'stopped', 'interrupted', 'cancelled', 'failed'])
const unavailable = (checkedAt = null) => ({ state: 'unavailable', model: null, checkedAt })

function observation(raw, { threadId, projectId, parent }) {
  if (!raw || typeof raw !== 'object' || isProxy(raw) || Array.isArray(raw)) return null
  const value = {}
  for (const key of ['state', 'model', 'threadId', 'projectId', 'parentThreadId', 'error', 'isError']) {
    const field = Object.getOwnPropertyDescriptor(raw, key)
    if (field && !Object.hasOwn(field, 'value')) return null
    value[key] = field?.value
  }
  if (value.error || value.isError || !states.has(value.state) ||
      (value.threadId !== undefined && value.threadId !== threadId) ||
      (projectId && value.projectId !== undefined && value.projectId !== projectId) ||
      (value.parentThreadId !== undefined && value.parentThreadId !== parent)) return null
  const model = value.model ?? null
  if (model !== null && (typeof model !== 'string' || !model.trim() || model.length > 300 ||
      !model.isWellFormed() || panelText(model) !== model ||
      /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(model) ||
      [threadId, projectId, parent].some(id => id && (model === id || (id.length >= 8 && model.includes(id)))))) return null
  return { state: value.state, model }
}

function entities(data, links) {
  const result = new Map()
  const linked = new Set(links.map(link => link.request))
  for (const task of data.tasks) {
    const target = linked.has(task.id)
    for (const [kind, items] of [['agent', task.agents], ['attempt', task.bot?.attempts]]) {
      for (const item of items ?? []) {
        delete item.live
        if (target) result.set(JSON.stringify([task.id, kind, item.id]), item)
      }
    }
  }
  return result
}

// Keep at most one in-flight probe per physical connection. Two recipients
// of a single observation share its timing but never share mutable live state.
export function createPanelLive({ readThread, now = Date.now, ttl = 12000, concurrency = 2 }) {
  if (typeof readThread !== 'function' || typeof now !== 'function' ||
      !Number.isSafeInteger(ttl) || ttl < 1 || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new TypeError('请提供有效的线程查询、时钟、刷新间隔和并发数。')
  }
  let active = new Map()
  const running = new Set()
  const due = (entry, time) => entry.polled === undefined || time < entry.polled || time - entry.polled >= ttl

  async function refresh(entries, started) {
    const first = entries[0]
    let result
    try {
      const reply = await readThread(first.threadId, first.projectId, first.parent)
      result = observation(reply, first)
    } catch {
      // A provider error can contain private paths or task content.
    }
    const time = now()
    const fresh = result && time >= started && time - started < ttl
    for (const entry of entries) {
      // Switching away and back can yield an identical key but a new binding.
      if (active.get(entry.key) !== entry) continue
      entry.polled = time
      entry.queuedAt = null
      entry.live = fresh ? { ...result, checkedAt: new Date(time).toISOString() }
        : unavailable(entry.live.checkedAt)
    }
  }

  function pump() {
    if (running.size >= concurrency) return
    const time = now()
    const batches = new Map()
    for (const entry of active.values()) {
      // Only a new desktop read may ask for another refresh. Completion of a
      // slow batch cannot by itself start an endless background polling cycle.
      if (entry.queuedAt == null || running.has(entry.connection)) continue
      let group = batches.get(entry.connection)
      if (!group) {
        group = { oldest: Infinity, entries: [] }
        batches.set(entry.connection, group)
      }
      group.entries.push(entry)
      group.oldest = Math.min(group.oldest, entry.queuedAt)
    }
    // A large set of slow or unavailable threads must not starve new rows.
    const pending = [...batches.values()].sort((a, b) => a.oldest - b.oldest)
    for (const { entries } of pending.slice(0, concurrency - running.size)) {
      const { connection } = entries[0]
      running.add(connection)
      void refresh(entries, time).finally(() => {
        running.delete(connection)
        pump()
      })
    }
  }

  return function project(data, links) {
    if (!Array.isArray(links)) links = [...links]
    const targets = entities(data, links)
    const next = new Map()
    const time = now()
    for (const { request, agent, attemptId, threadId, projectId = null, parent = null } of links) {
      if (!threadId || Boolean(agent) === Boolean(attemptId)) continue
      const recipient = JSON.stringify([request, attemptId ? 'attempt' : 'agent', attemptId ?? agent])
      const item = targets.get(recipient)
      if (!item) continue
      const connection = JSON.stringify([data.selected, projectId, parent, threadId])
      const key = JSON.stringify([connection, recipient, item.role])
      const entry = active.get(key) ?? { key, connection, projectId, parent, threadId, live: unavailable() }
      next.set(key, entry)
      if (due(entry, time)) {
        entry.queuedAt ??= time
        item.live = unavailable(entry.live.checkedAt)
      } else item.live = { ...entry.live }
    }
    active = next
    pump()
    return data
  }
}
