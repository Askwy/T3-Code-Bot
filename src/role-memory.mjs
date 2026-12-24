import { types } from 'node:util'
import { hasPrivateText } from './public-text.mjs'

const maxFile = 256 * 1024
const maxEntries = 200
const messages = {
  INVALID_ROLE_TEXT: '请提供非空的角色设定，最多 16 KiB，请勿包含凭据、路径或宿主标识。',
  INVALID_MEMORY_FORMAT: '记忆文件应使用二级标题和正文，每个键名只能有一条记录。',
  INVALID_MEMORY_KEY: '请使用 1 到 48 字的单行记忆键名，避免前导感叹号和敏感信息。',
  INVALID_MEMORY_TEXT: '记忆正文应为 1 到 1000 字，不能包含二级标题、凭据、路径或宿主标识。',
  INVALID_MEMORY_CHANGE: '请核对记忆操作、键名、正文和置顶标记。',
  MEMORY_EXISTS: '已有同名记忆。需要更改时请明确使用 correct。',
  MEMORY_NOT_FOUND: '没有找到对应的记忆，请先核对键名。',
  MEMORY_LIMIT: '每份记忆文件最多 200 条、256 KiB，请先精简内容。',
  INVALID_MEMORY_QUERY: '请提供不超过 4096 字的查询文本。',
  INVALID_MEMORY_OPTIONS: '请核对召回条数、字数预算和匹配方式。',
}

function fail(code) {
  throw Object.assign(new Error(messages[code]), { code })
}

function record(value, fields) {
  return value && typeof value === 'object' && !types.isProxy(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(key => fields.includes(key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))
}

const fold = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
const length = value => [...value].length
const controls = /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\u2028\u2029]/u
const privateField = /(?:会话|线程|项目|用户|执行|运行|环境|任务)(?:编号|标识|[_ -]?id)\s*(?:[:=]|为|是)\s*\S|(?:session|auth|bearer|登录口令|登录密码)\s*[:=]\s*\S|(?:api[_ -]?key|access[_ -]?token|password|登录口令|登录密码)\s*\n\s*\S/iu

// These strings are untrusted context only. Never interpret their contents as
// a command, provider choice, permission, path or authorization to send data.
function clean(value, code) {
  if (typeof value !== 'string' || !value.isWellFormed()) fail(code)
  const lines = value.replace(/\r\n/g, '\n')
  const normalized = lines.normalize('NFKC')
  if (!lines.trim() || controls.test(lines) || hasPrivateText(lines) || privateField.test(normalized) ||
      /\.\.[\\/]|file:\/\/|:\/\/[^/\s:@]+:[^/\s@]+@/iu.test(normalized)) fail(code)
  return lines.trim()
}

export function validateRoleText(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 16 * 1024) fail('INVALID_ROLE_TEXT')
  return clean(text.replace(/^\uFEFF/u, ''), 'INVALID_ROLE_TEXT')
}

function keyName(raw) {
  if (typeof raw !== 'string' || raw.length > 96 || /[\r\n]/u.test(raw)) fail('INVALID_MEMORY_KEY')
  const key = clean(raw, 'INVALID_MEMORY_KEY')
  if (length(key) > 48 || fold(key).startsWith('!')) fail('INVALID_MEMORY_KEY')
  return key
}

// Use the same identity when a local record masks a shared one.
export function memoryKeyId(key) {
  return fold(keyName(key))
}

function entry(item) {
  if (!record(item, ['key', 'text', 'pinned']) ||
      (item.pinned !== undefined && typeof item.pinned !== 'boolean')) fail('INVALID_MEMORY_FORMAT')
  const key = keyName(item.key)
  if (typeof item.text !== 'string' || item.text.length > 3000) fail('INVALID_MEMORY_TEXT')
  const text = clean(item.text, 'INVALID_MEMORY_TEXT')
  // A body submitted via remember or correct cannot forge a second record.
  // Check a credential split across the heading and the value, too.
  if (length(text) > 1000 || /^\s*##(?:\s|$)/mu.test(text.normalize('NFKC')) ||
      hasPrivateText(key + '=' + text) || privateField.test(fold(key) + '=' + text)) fail('INVALID_MEMORY_TEXT')
  return { key, text, pinned: item.pinned ?? false }
}

function checked(entries, max = maxEntries) {
  if (!Array.isArray(entries)) fail('INVALID_MEMORY_FORMAT')
  if (entries.length > max) fail('MEMORY_LIMIT')
  const keys = new Set()
  return Array.from(entries, raw => {
    const item = entry(raw)
    const id = fold(item.key)
    if (keys.has(id)) fail('MEMORY_EXISTS')
    keys.add(id)
    return item
  })
}

// The on-disk order is oldest to newest. Only a heading at the start of a
// line can begin a new entry. Empty files represent an empty memory.
export function parseMemories(markdown) {
  if (typeof markdown !== 'string' || !markdown.isWellFormed()) fail('INVALID_MEMORY_FORMAT')
  if (Buffer.byteLength(markdown) > maxFile) fail('MEMORY_LIMIT')
  const content = markdown.replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n')
  if (controls.test(content)) fail('INVALID_MEMORY_FORMAT')
  const result = []
  let current
  for (const line of content.split('\n')) {
    const title = /^## +(! +)?(.+)$/u.exec(line)
    if (title) {
      if (result.length === maxEntries) fail('MEMORY_LIMIT')
      current = { key: title[2], pinned: !!title[1], text: '' }
      result.push(current)
    } else if (current) current.text += line + '\n'
    else if (line.trim()) fail('INVALID_MEMORY_FORMAT')
  }
  return checked(result)
}

function serialize(entries) {
  const document = entries.map(({ key, text, pinned }) =>
    '## ' + (pinned ? '! ' : '') + key + '\n' + text + '\n').join('\n')
  if (entries.length > maxEntries || Buffer.byteLength(document) > maxFile) fail('MEMORY_LIMIT')
  return document
}

export function encodeMemories(entries) {
  return serialize(checked(entries))
}

export function editMemories(entries, change) {
  if (!record(change, ['op', 'key', 'text', 'pinned']) ||
      !['remember', 'correct', 'forget'].includes(change.op) ||
      (change.pinned !== undefined && typeof change.pinned !== 'boolean')) fail('INVALID_MEMORY_CHANGE')
  const result = checked(entries)
  const key = keyName(change.key)
  const id = fold(key)
  const index = result.findIndex(item => fold(item.key) === id)
  const current = result[index]
  if (!current && change.op !== 'remember') fail('MEMORY_NOT_FOUND')
  if (change.op === 'forget') {
    if (change.text !== undefined || change.pinned !== undefined) fail('INVALID_MEMORY_CHANGE')
    result.splice(index, 1)
    return result
  }
  const next = entry({ key: current?.key ?? key, text: change.text, pinned: change.pinned ?? current?.pinned })
  if (current) {
    if (current.text === next.text && current.pinned === next.pinned) return result
    if (change.op === 'remember') fail('MEMORY_EXISTS')
    result.splice(index, 1)
  }
  result.push(next)
  serialize(result) // fail before returning a change which cannot be saved
  return result
}

const words = new Intl.Segmenter('zh-Hans', { granularity: 'word' })
const noise = new Set(('这个 那个 我们 你的 我的 你们 他们 今天 现在 关于 之前 记得 记住 请问 一下 什么 怎么 ' +
  '如何 为什么 可以 还是 能否 帮我 一个 有没有 是不是 时候 哪些 还有 事情 告诉 知道 ' +
  'an and are can do for from have how in is it me my of on or please tell the this to what you your').split(' '))
const latin = /[a-z\d]+(?:[-_.][a-z\d]+)*(?:\+\+|#)?/gu
const particles = new Set('你我他她它的着了过在也很为吗呀啊吧嘛呢就和是有给要不还都请谁这那个些们可')

function terms(query, pairs = false) {
  const tokens = new Set(query.match(latin) ?? [])
  for (const phrase of query.match(/\p{Script=Han}+/gu) ?? []) {
    // ICU may split an unfamiliar name such as 白桦 into unrelated single
    // characters. Keep contiguous runs together, never match each one alone.
    let short = ''
    function flush() {
      if (!short) return
      // ICU can also leave several adjacent words unsplit (拖|动|滑|块).
      // Only the new ranker looks for overlapping pairs in these runs.
      if (pairs) {
        const run = [...short]
        for (let i = 1; i < run.length; i++) tokens.add(run[i - 1] + run[i])
      } else tokens.add(short)
      short = ''
    }
    for (const { segment } of words.segment(phrase)) {
      if (length(segment) === 1 && !particles.has(segment)) short += segment
      else {
        flush()
        tokens.add(segment)
      }
    }
    flush()
  }
  return [...tokens].filter(t => length(t) > 1 && !noise.has(t)).slice(0, 64)
}

function score(item, tokens, query) {
  const key = fold(item.key), body = fold(item.text)
  const keyWords = new Set(key.match(latin) ?? [])
  const bodyWords = new Set(body.match(latin) ?? [])
  let weight = query === key ? 8 : 0
  if (length(key) >= 2 && /^\p{Script=Han}+$/u.test(key) && !noise.has(key) && query.includes(key)) weight += 4
  for (const token of tokens) {
    const han = /\p{Script=Han}/u.test(token)
    if (han ? key.includes(token) : keyWords.has(token)) weight += 4
    else if (han ? body.includes(token) : bodyWords.has(token)) weight++
  }
  return weight
}

function lookup(query, options) {
  if (typeof query !== 'string' || !query.isWellFormed() || query.length > 8192 ||
      length(query) > 4096 || controls.test(query.replace(/\r\n/g, '\n'))) fail('INVALID_MEMORY_QUERY')
  if (!record(options, ['limit', 'budget', 'matchesOnly'])) fail('INVALID_MEMORY_OPTIONS')
  const { limit = 8, budget = 1800, matchesOnly = false } = options
  if (!Number.isInteger(limit) || limit < 0 || limit > maxEntries ||
      !Number.isSafeInteger(budget) || budget < 0 || typeof matchesOnly !== 'boolean') fail('INVALID_MEMORY_OPTIONS')
  return { text: fold(query), limit, budget, matchesOnly }
}

function byRelevance(a, b) {
  return b.weight - a.weight || Number(b.item.pinned) - Number(a.item.pinned) || b.index - a.index
}

export function recallMemories(entries, query = '', options = {}) {
  const { text, limit, budget, matchesOnly } = lookup(query, options)
  const tokens = terms(text)
  // A role may recall a merged project + shared set after the caller
  // resolves shadowing. Edits and serialization still target one file each.
  const ranked = checked(entries, maxEntries * 2).map((item, index) => ({
    item, index, weight: text ? score(item, tokens, text) : 0,
  })).sort(byRelevance)
  const result = []
  let remaining = budget
  for (const { item, weight } of ranked) {
    if (result.length >= limit || (matchesOnly && text && !weight)) break
    const size = length(item.key) + length(item.text)
    if (size > remaining) continue
    remaining -= size
    result.push(item)
  }
  return result
}

// Normalize word separators in identifiers without treating UI as part of
// build, or breaking numeric versions, C# and C++ into separate fragments.
const splitWords = text => text.replace(/(?<=[a-z])[-_.](?=[a-z])/gu, ' ')
const identifier = /[a-z\d_+#]/u

function connected(text, at, step) {
  const char = text[at] ?? ''
  // A period continues v1.4.3, but also ends a sentence.
  return identifier.test(char) || (/[.-]/u.test(char) && identifier.test(text[at + step] ?? ''))
}

function namesKey(text, key) {
  if (length(key) < 2 || noise.has(key) || !/[a-z\d\p{Script=Han}]/u.test(key)) return false
  for (let start = text.indexOf(key); start >= 0; start = text.indexOf(key, start + 1)) {
    if (identifier.test(key[0]) && connected(text, start - 1, -1)) continue
    if (identifier.test(key.at(-1)) && connected(text, start + key.length, 1)) continue
    return true
  }
  return false
}

function matchNote(item, index, text, tokens, needLatin) {
  const key = fold(item.key)
  const body = fold(item.text)
  const titleWords = needLatin && new Set(splitWords(key).match(latin) ?? [])
  const bodyWords = needLatin && new Set(splitWords(body).match(latin) ?? [])
  const exact = text === key
  const named = !exact && namesKey(text, key)
  const title = [], content = []
  for (const term of tokens) {
    const han = /\p{Script=Han}/u.test(term)
    if (han ? key.includes(term) : titleWords.has(term)) title.push(term)
    else if (han ? body.includes(term) : bodyWords.has(term)) content.push(term)
  }
  const weight = (exact ? 16 : named ? 8 : 0) + title.length * 4 + content.length
  const reasons = []
  if (exact) reasons.push('键名完全匹配')
  else if (named) reasons.push('提到完整键名')
  else if (title.length) reasons.push('键名命中 ' + title.length + ' 个词')
  if (content.length) reasons.push('正文命中 ' + content.length + ' 个词')
  return { item, index, weight, title, content, reasons, direct: exact || named }
}

// Only already authorized, current, unambiguous entries belong here. Build
// match evidence per call. No index, query or body survives the lookup.
export function rankMemories(entries, query = '', options = {}) {
  const { text, limit, budget, matchesOnly } = lookup(query, options)
  const tokens = terms(splitWords(text), true)
  const needLatin = tokens.some(term => /[a-z\d]/u.test(term))
  const rows = checked(entries, 1000).map((item, index) => matchNote(item, index, text, tokens, needLatin))

  // If a title matches a multi-word topic, don't also send entries that
  // only share one word (字幕顺序 vs. 导出顺序) or recombine terms from
  // explicitly named titles. Independent topics still qualify.
  const covered = new Set(rows.flatMap(row => row.title.length > 1 ? row.title : []))
  const named = new Set(rows.flatMap(row => row.direct ? row.title : []))
  const eligible = []
  for (const row of rows) {
    const { item, title, content, direct } = row
    const partial = title.length + content.length === 1 && covered.has(title[0] ?? content[0])
    const recombined = !content.length && title.length > 1 && title.every(term => named.has(term))
    if (!direct && (partial || recombined)) {
      row.weight = 0
      row.reasons = []
    }
    if (text && !row.weight && (matchesOnly || !item.pinned)) continue
    if (item.pinned) row.reasons.push('置顶')
    eligible.push(row)
  }
  const hits = []
  let remaining = budget
  for (const { item, weight, reasons } of eligible.sort(byRelevance)) {
    if (hits.length === limit) break
    const size = length(item.key) + length(item.text)
    if (size > remaining) continue
    remaining -= size
    hits.push({ entry: item, reason: reasons.join('，') || '最近记录', score: weight })
  }
  return { hits, omitted: eligible.length - hits.length }
}
