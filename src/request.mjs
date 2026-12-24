import { normalizeCatalog, normalizeSelection } from './catalog.mjs'
import { parseIntent } from './intent.mjs'

const scopes = ['request', 'thread', 'project', 'global']
const roles = ['lead', 'implement', 'review']
const sources = ['currentThread', 'projectDefault', 'selected']
const budgets = ['maxConcurrentChildren', 'maxReviewRounds']

function check(test, message) {
  if (!test) throw new TypeError(message)
}

// The CLI accepts JSON, never JavaScript expressions or provider configuration.
function object(value, name, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)), name + ' 应为对象。')
  for (const key of Object.keys(value)) {
    check(!['__proto__', 'prototype', 'constructor'].includes(key) && (!keys || keys.includes(key)),
      name + ' 含不支持的字段，请检查拼写和作用域。')
  }
  return value
}

function stableId(id) {
  return typeof id === 'string' && !!id && id === id.trim() &&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(id)
}

function aliasName(key) {
  check(typeof key === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(key) &&
    !['constructor', 'prototype', '__proto__'].includes(key), '别名应为不带 @ 的字母数字标识，可含 . _ -。')
  return key
}

function normalizeRule(value) {
  object(value, '角色', ['alias', 'instanceId', 'model', 'options', 'source', 'independent'])
  const { independent, ...ref } = value
  check(independent === undefined || typeof independent === 'boolean', '独立审查标记必须为布尔值。')
  let target
  if (Object.hasOwn(ref, 'source')) {
    check(Object.keys(ref).length === 1 && sources.includes(ref.source),
      '请只指定一个有效来源，例如 currentThread 或 projectDefault。')
    target = { source: ref.source }
  } else if (Object.hasOwn(ref, 'alias')) {
    check(Object.keys(ref).length === 1, '别名不能与其他模型选择同时使用。')
    target = { alias: aliasName(ref.alias) }
  } else {
    target = normalizeSelection(ref)
  }
  if (independent !== undefined) target.independent = independent
  return target
}

function normalizePolicies(policies, prompt) {
  const result = {}
  const limits = {}
  for (const [scope, item] of Object.entries(object(policies, 'policies', scopes))) {
    object(item, '策略', ['version', 'scope', 'mode', 'roles', 'onUnavailable', 'limits'])
    check(item.version === undefined || item.version === 1, '策略只支持 version 1。')
    check(item.scope === undefined || item.scope === scope, '策略所属层级与 scope 不一致。')
    check(item.mode === undefined || ['manual', 'hybrid'].includes(item.mode), '第一阶段仅支持手动或混合分工。')
    check(item.onUnavailable === undefined || item.onUnavailable === 'ask', '模型不可用时只能提示改选。')
    const rules = Object.entries(object(item.roles, 'roles', roles))
    result[scope] = { roles: Object.fromEntries(rules.map(([key, rule]) => [key, normalizeRule(rule)])) }
    if (item.limits !== undefined) {
      for (const [key, n] of Object.entries(object(item.limits, 'limits', budgets))) {
        check(Number.isSafeInteger(n) && n >= 0, '预览的执行上限必须为非负整数。')
        // A narrow scope can reduce a budget, never expand a broader cap.
        limits[key] = Math.min(limits[key] ?? n, n)
      }
    }
  }
  const intent = prompt === undefined ? null : parseIntent(prompt)
  if (intent) {
    const { scope, roles: overrides } = intent
    result[scope] = { roles: { ...result[scope]?.roles, ...overrides } }
  }
  for (const scope of scopes) {
    if (policies[scope]?.mode === 'manual') {
      check(roles.every(role => Object.hasOwn(result[scope].roles, role)),
        '手动模式需明确指定主控、编码和审查的来源。局部覆盖请用 hybrid。')
    }
  }
  return { policies: result, limits, intent }
}

export function normalizeRequest(input) {
  object(input, '请求', ['v', 'op', 'environmentId', 'capabilities', 'currentThread', 'projectDefault',
    'selected', 'aliases', 'policies', 'allowedInstances', 'access', 'prompt'])
  check(input.v === 1 && input.op === 'policy.resolve', '仅支持 v=1 的 policy.resolve 只读请求。')
  const catalog = normalizeCatalog(input.capabilities, input.environmentId)
  const bindings = Object.entries(object(input.aliases === undefined ? {} : input.aliases, 'aliases'))
  const aliases = Object.fromEntries(bindings.map(([key, value]) => {
    const selection = normalizeSelection(value)
    check(selection, '别名必须指向明确的实例和模型。')
    return [aliasName(key), selection]
  }))

  const access = object(input.access === undefined ? {} : input.access, 'access')
  for (const [id, level] of Object.entries(access)) {
    check(stableId(id) && ['summary', 'project', 'none', 'unknown'].includes(level),
      '资料范围请用 summary、project、none 或 unknown。')
  }
  const permitted = input.allowedInstances
  check(permitted == null || (Array.isArray(permitted) && permitted.every(stableId)),
    'allowedInstances 应为实例标识数组。')
  return {
    catalog, aliases, access, allowedInstances: permitted ?? null,
    currentThread: input.currentThread === undefined ? catalog.inherited : normalizeSelection(input.currentThread),
    projectDefault: normalizeSelection(input.projectDefault),
    selected: normalizeSelection(input.selected),
    ...normalizePolicies(input.policies === undefined ? {} : input.policies, input.prompt),
  }
}
