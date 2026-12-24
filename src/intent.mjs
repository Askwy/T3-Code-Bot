// Deliberately finite preview grammar. Only names prefixed with @ refer to aliases.
const scopeNames = {
  thread: ['本次会话', '这次会话', '当前会话', '本会话', '当前线程', '本线程', '当前对话', '本对话'],
  project: ['当前项目', '这个项目', '本项目', '该项目'],
  global: ['全局', '所有项目'],
  request: ['本次任务', '这次任务', '当前任务', '本任务', '本次需求', '本次', '此次', '这次'],
}
const scopes = new Map(Object.entries(scopeNames).flatMap(([scope, names]) =>
  names.map(name => [name, scope])))
const scopePrefix = new RegExp('^(?:仅|只)?(?:对)?(' + [...scopes.keys()].join('|') +
  ')(?:中|内)?(?:生效|预览)?(?:模型分工|分工)?[:：]?')

const roleWords = '(主控|编码|实现|开发|(?:独立)?(?:审查|复核|审核|评审))'
const assignment = new RegExp('^(?:把|将|换|更换|切换)?' + roleWords +
  '(?:模型)?(?:跟随|沿用|用|使用|选用|采用|换成|换为|换到|切到|切换为|切换到|改为|改用|改成|指定为|为|：|:|=)(.+)$')
const reversed = new RegExp('^(?:用|使用|采用|让|由)(.+?)(?:来|负责|做|进行|担任)?' + roleWords + '$')
const unsupported = '无法识别完整的分工预览。请用“主控跟随当前线程，编码用项目默认，审查用 @review-choice”格式。'

function parseChoice(text, alias) {
  if (text === '@' && alias) return { alias }
  if (/^(?:当前模型|(?:当前|本)(?:线程|会话|对话)(?:的?模型)?)$/u.test(text)) {
    return { source: 'currentThread' }
  }
  if (/^(?:当前|本)?项目默认(?:模型)?$/u.test(text)) return { source: 'projectDefault' }
  if (/^(?:我(?:已|刚)?选(?:择|中)?的(?:模型)?|已选(?:中|择)?的?模型)$/u.test(text)) {
    return { source: 'selected' }
  }
  throw new TypeError('模型来源须为当前线程、项目默认、我选的模型或明确的英文别名（如 @review-choice）。')
}

function parseRole(text, alias) {
  const match = assignment.exec(text)
  const reverse = !match && reversed.exec(text)
  if (!match && !reverse) throw new TypeError(unsupported)
  const name = match ? match[1] : reverse[2]
  const rule = parseChoice(match ? match[2] : reverse[1], alias)
  if (name === '主控') return ['lead', rule]
  if (['编码', '实现', '开发'].includes(name)) return ['implement', rule]
  return ['review', { ...rule, independent: true }]
}

/** Parse preferences only. Unknown clauses invalidate the whole prompt. */
export function parseIntent(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 1024 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(prompt)) {
    throw new TypeError('请提供不超过 1024 个字符的分工预览文本。')
  }
  const body = prompt.trim()
    .replace(/^bot(?:\s*[,，:：]\s*|\s+)/iu, '')
    .replace(/^(?:请(?:帮我)?|帮我)?\s*(?:预览(?:一下)?(?:模型分工|分工)?\s*[:：]?)?/u, '')
    .replace(/[。！!]+$/u, '')
  let scope
  let exclusive = false
  const roles = {}
  for (const clause of body.split(/[,，;；、。\r\n]+/u)) {
    if (!clause.trim()) continue
    // Protect token boundaries before removing Chinese spacing. Never join "@a b" into "@ab".
    const alias = /[@＠]([A-Za-z0-9][A-Za-z0-9_.-]{0,127})/u.exec(clause)
    let text = (alias ? clause.replace(alias[0], '@') : clause).replace(/\s+/gu, '')
    const prefix = scopePrefix.exec(text)
    if (prefix) {
      const next = scopes.get(prefix[1])
      if (scope && scope !== next) throw new TypeError('一次预览只能指定一个作用域。')
      scope = next
      text = text.slice(prefix[0].length)
      if (!text) continue
    }
    const only = /^(?:仅|只)/u.test(text)
    const [role, rule] = parseRole(only ? text.slice(1) : text, alias?.[1])
    if (Object.hasOwn(roles, role)) throw new TypeError('同一角色请只指定一次模型。')
    if (exclusive || (only && Object.keys(roles).length)) {
      throw new TypeError('仅替换一个角色时，不能同时指定其他角色。')
    }
    exclusive = only
    roles[role] = rule
  }
  if (!Object.keys(roles).length) throw new TypeError(unsupported)
  return { scope: scope ?? 'request', roles }
}
