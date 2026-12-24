import { id, list, text, write } from './store.mjs'
import { queryTerms, rankLesson } from './lesson-search.mjs'
import { hasPrivateText } from './public-text.mjs'

function record(input) {
  const fields = {
    title: text(input.title, '经验标题', 160),
    tags: list(input.tags, '模块、风险或症状 tags'),
    conditions: text(input.conditions, '适用条件'),
    practice: text(input.practice, '建议做法'),
    evidence: text(input.evidence, '证据摘要'),
    source: text(input.source, '来源指针'),
    portable: null,
  }
  if (!fields.tags.length) throw new Error('至少需要一个检索标签')
  // The portable summary is deliberately separate from the local case.
  // Never fall back to the full record for cross-project results.
  if (input.portable != null) {
    fields.portable = {
      conditions: text(input.portable.conditions, '通用适用条件', 600),
      practice: text(input.portable.practice, '通用做法', 600),
    }
  }
  return fields
}

function unpack(row) {
  return { ...row, tags: JSON.parse(row.tags), portable: JSON.parse(row.portable) }
}

function read(db, project, lessonId) {
  const row = db.prepare('SELECT * FROM lessons WHERE id=? AND project=?').get(lessonId, project)
  if (!row) throw new Error('当前项目中找不到这条经验')
  return unpack(row)
}

function event(db, item, action, details) {
  db.prepare('INSERT INTO lesson_events (lesson,revision,event,details,created) VALUES (?,?,?,?,?)')
    .run(item.id, item.revision, action, JSON.stringify(details), item.updated)
}

export function learn(db, project, input) {
  const fields = record(input)
  return write(db, () => {
    const existing = db.prepare('SELECT * FROM lessons WHERE project=? AND title=? AND source=?')
      .get(project, fields.title, fields.source)
    if (existing) {
      const item = unpack(existing)
      if (Object.keys(fields).every(key => JSON.stringify(item[key]) === JSON.stringify(fields[key]))) return item
      throw new Error(`已有同一来源的同名经验，请先读取再修订 ${existing.id}`)
    }
    const lessonId = id()
    const now = new Date().toISOString()
    db.prepare(`INSERT INTO lessons
      (id,project,title,tags,conditions,practice,evidence,source,portable,state,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,'candidate',?,?)`)
      .run(lessonId, project, fields.title, JSON.stringify(fields.tags), fields.conditions, fields.practice,
        fields.evidence, fields.source, fields.portable && JSON.stringify(fields.portable), now, now)
    const item = read(db, project, lessonId)
    event(db, item, 'learn', { source: fields.source })
    return item
  })
}

export function lesson(db, project, lessonId) {
  const item = read(db, project, lessonId)
  const events = db.prepare('SELECT revision,event,details,created FROM lesson_events WHERE lesson=? ORDER BY revision')
    .all(lessonId).map(row => ({ ...row, details: JSON.parse(row.details) }))
  return { ...item, events }
}

function assessment(input, item) {
  const source = text(input.source, '后续验证来源')
  if (source === item.source || item.events.some(e => e.event === 'assess' && e.details.source === source)) {
    throw new Error('请使用另一项同类任务的实际验证记录，原始案例或重复记录不能再次作为验证')
  }
  if (typeof input.useful !== 'boolean' || typeof input.qualityHeld !== 'boolean') {
    throw new Error('请明确说明收益是否得到证实 useful、关键质量是否保持 qualityHeld')
  }
  return {
    source, useful: input.useful, qualityHeld: input.qualityHeld,
    outcome: text(input.outcome, '实际效果与基线对比'),
    rework: text(input.rework, '返工情况'), missed: text(input.missed, '漏检情况'),
  }
}

export function updateLesson(db, project, lessonId, action, input) {
  return write(db, () => {
    const item = lesson(db, project, lessonId)
    if (input.revision !== item.revision) throw new Error('请先读取经验，提交最新的 revision，避免覆盖其他会话的修订')
    let state
    let fields = item
    let details
    if (action === 'assess') {
      if (item.state === 'retired') throw new Error('停用经验需要先重新核对并修订适用条件')
      details = assessment(input, item)
      state = details.useful && details.qualityHeld ? 'preferred' : 'candidate'
    } else if (action === 'revise') {
      details = { reason: text(input.reason, '修订依据'), previous: {
        conditions: item.conditions, practice: item.practice, state: item.state, source: item.source,
      } }
      // An old portable summary can become misleading after the scope changes.
      fields = record({ ...item, ...input, portable: input.portable ?? null })
      state = 'candidate'
    } else if (action === 'retire') {
      state = 'retired'
      details = { reason: text(input.reason, '停用依据') }
    } else {
      throw new Error('未知的经验操作')
    }
    db.prepare(`UPDATE lessons SET title=?, tags=?, conditions=?, practice=?, evidence=?, source=?, portable=?,
      state=?, revision=revision+1, updated=? WHERE id=? AND project=?`)
      .run(fields.title, JSON.stringify(fields.tags), fields.conditions, fields.practice, fields.evidence,
        fields.source, fields.portable && JSON.stringify(fields.portable), state, new Date().toISOString(), lessonId, project)
    const updated = read(db, project, lessonId)
    event(db, updated, action, details)
    return updated
  })
}

export function index(db, project, limit = 24) {
  const rows = db.prepare(`SELECT id,title,tags,state,revision FROM lessons
    WHERE project=? AND state!='retired' ORDER BY state='preferred' DESC, updated DESC LIMIT ?`)
    .all(project, limit + 1)
  return { more: rows.length > limit, items: rows.slice(0, limit).map(row => ({ ...row, tags: JSON.parse(row.tags) })) }
}

function shareable(value) {
  return typeof value === 'string' && !!value.trim() && value.length <= 600 && !hasPrivateText(value)
}

export function searchLessons(db, project, query, cross = false) {
  if (typeof cross !== 'boolean') throw new TypeError('跨项目开关应为布尔值')
  const parsed = queryTerms(typeof query === 'string' && !query.trim() ? '' : text(query, '检索词', 200))
  const best = []
  if (!parsed.tokens.length) return { terms: [], matches: [] }
  if (cross && !db.prepare('SELECT 1 FROM projects WHERE tag=?').get(project)) {
    return { terms: parsed.terms, matches: [] }
  }
  // The cross-project cursor projects only the two public strings. In
  // particular, extra keys in older portable records cannot escape here.
  const sql = cross
    ? `SELECT json_extract(portable,'$.conditions') AS conditions,
              json_extract(portable,'$.practice') AS practice
       FROM lessons WHERE project!=? AND state!='retired' AND portable IS NOT NULL AND
         CASE WHEN json_valid(portable) THEN json_type(portable,'$.conditions')='text'
           AND json_type(portable,'$.practice')='text' ELSE 0 END`
    : `SELECT * FROM lessons WHERE project=? AND state!='retired'`
  const rows = db.prepare(sql + " ORDER BY state='preferred' DESC, updated DESC, rowid DESC").iterate(project)
  for (const row of rows) {
    if (cross && (!shareable(row.conditions) || !shareable(row.practice))) continue
    const item = cross ? { conditions: row.conditions, practice: row.practice } : unpack(row)
    const hit = rankLesson(item, parsed, cross)
    if (!hit) continue
    // Keep only the best dozen while streaming. SQL supplies the stable
    // preference, recency and insertion-order tie breakers.
    const i = best.findIndex(existing => hit.score > existing.score)
    if (i === -1) {
      if (best.length < 12) best.push(hit)
    } else {
      best.splice(i, 0, hit)
      if (best.length > 12) best.pop()
    }
  }
  return { terms: parsed.terms, matches: best.map(({ item, reasons }) => ({ item, reasons })) }
}

export function find(db, project, query, cross = false) {
  return searchLessons(db, project, query, cross).matches.map(match => match.item)
}
