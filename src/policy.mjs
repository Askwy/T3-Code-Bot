// The caller provides one normalized T3 environment. A plan never contacts it.
const scopes = ['request', 'thread', 'project', 'global']
const originText = {
  currentThread: '沿用当前线程。',
  projectDefault: '沿用项目默认设置。',
  selected: '采用用户所选模型。',
  alias: '按指定别名匹配。',
  explicit: '按指定实例和模型标识匹配。',
}
const blocked = (code, reason) => ({ status: 'blocked', code, reason })
const ask = (code, reason) => ({ status: 'needs_input', code, reason })
const plan = (code, reason) => ({ status: 'planned', code, reason })

function preference(policies, role) {
  for (const scope of scopes) {
    const rules = policies?.[scope]?.roles
    if (rules && Object.hasOwn(rules, role)) return { scope, rule: rules[role] }
  }
  return { scope: 'default', rule: { source: role === 'lead' ? 'currentThread' : 'projectDefault' } }
}

// A shortcut belongs to the explicit instruction, not to unrelated stored
// preferences that happen to use the same "selected" source.
export function acceptsPick(intent, scope, role) {
  return !intent || (intent.scope === scope && intent.roles[role]?.source === 'selected')
}

function target(input, rule, selection) {
  if (Object.hasOwn(rule, 'alias')) {
    if (!Object.hasOwn(input.aliases ?? {}, rule.alias)) {
      return ask('ALIAS_NOT_FOUND', '当前环境没有这个别名，请重新绑定或选择模型。')
    }
    return { ref: input.aliases[rule.alias] }
  }
  if (!Object.hasOwn(rule, 'source')) return { ref: rule }
  switch (rule.source) {
    case 'currentThread':
      return input.currentThread ? { ref: input.currentThread }
        : ask('CURRENT_THREAD_MISSING', '缺少当前线程的模型信息，请在 T3 确认或重新选择。')
    case 'projectDefault':
      return input.projectDefault ? { ref: input.projectDefault }
        : ask('PROJECT_DEFAULT_MISSING', '没有可核对的项目默认模型，请明确选择该角色的模型。')
    case 'selected':
      return selection ? { ref: selection }
        : ask('SELECTION_REQUIRED', '请从有权限的候选中选择本次使用的具体模型。')
    default:
      return blocked('INVALID_SOURCE', '模型来源无效，请检查角色偏好。')
  }
}

export function capabilityIssue(provider, role, leadId, runtimeMode) {
  // T3 may list models for a disabled instance. Its child flags alone do not
  // describe whether a provider can lead a thread.
  if (provider.constraints.some(note =>
    /^(?:provider instance is |instance is |provider is )?disabled\.?$/i.test(note.trim()) ||
    /^(?:服务商)?(?:实例)?已(?:停用|禁用)。?$/.test(note.trim())
  )) {
    return blocked('INSTANCE_DISABLED', '该实例已停用。请在 T3 核对实例状态或重新选择。')
  }
  if (runtimeMode && provider.runtimeModes && !provider.runtimeModes.includes(runtimeMode)) {
    return blocked('RUNTIME_UNSUPPORTED', '目标实例不支持当前权限模式，预览不会调整权限。')
  }
  if (role !== 'lead' && !provider.canRunChildTask) {
    return blocked('CHILD_UNSUPPORTED', '该实例无法承接子任务，请选择其他已授权实例。')
  }
  if (role !== 'lead' && !provider.canRunCrossProviderChildTask && provider.providerInstanceId !== leadId) {
    return leadId
      ? blocked('CROSS_INSTANCE_UNSUPPORTED', '该实例不支持从计划中的主控实例跨实例委派。')
      : ask('LEAD_REQUIRED', '需要先确定主控实例，再核对子任务是否可用。')
  }
  if (provider.constraints.length) {
    return ask('HOST_CONSTRAINT', '宿主报告了额外限制，请在 T3 核对后再选择。')
  }
  return null
}

function selectionIssue(provider, ref) {
  const model = provider.models.find(item => item.id === ref.model)
  if (!model) {
    if (provider.omittedModels > 0) {
      return ask('CATALOG_TRUNCATED', '模型列表已截断，需要在 T3 中查询目标模型后再预览。')
    }
    if (!provider.models.length) {
      return ask('CATALOG_EMPTY', '该实例未列出任何模型，请核对目录或登录状态后重新选择。')
    }
    return blocked('MODEL_NOT_FOUND', '目标模型不在该实例的目录中，请确认模型标识。')
  }
  return optionIssue(model, ref.options)
}

function optionIssue(model, options) {
  for (const [key, value] of Object.entries(options ?? {})) {
    const option = model.options.find(entry => entry.id === key)
    if (!option) return blocked('OPTION_UNSUPPORTED', '目标模型不支持所选参数，请核对模型参数名。')
    if (!option.values.includes(value)) {
      return blocked('OPTION_VALUE_UNSUPPORTED', '参数 ' + option.id + ' 的值或类型不兼容，请按该模型的可选值重新选择。')
    }
  }
  return null
}

function sameOptions(a = {}, b = {}) {
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(key => Object.hasOwn(b, key) && a[key] === b[key])
}

function boundary(role, current, ref, independent) {
  if (role !== 'lead') {
    return plan('NEXT_ASSIGNMENT', independent
      ? '计划用于下一次派工。须另行核实执行者未参与实现，模型不同不能证明独立。'
      : '计划用于下一次派工，现有执行和主控设置保持不变。')
  }
  if (!current) {
    return ask('CURRENT_THREAD_MISSING', '缺少当前线程的模型信息，请先核对当前设置，再确认换模时机。')
  }
  if (ref.instanceId !== current.instanceId) {
    return plan('LEAD_AFTER_IDLE', '先保存检查点并确认可传递历史，待线程空闲后在 T3 切换，下一回合核验。')
  }
  if (ref.model !== current.model || !sameOptions(ref.options, current.options)) {
    return plan('LEAD_NEXT_TURN', '本回合沿用原模型与参数，在 T3 选择新配置后于下一回合核验。')
  }
  return plan('LEAD_CURRENT', '与当前线程的模型和参数一致，无需换模。')
}

function resolveRole(input, role, leadId) {
  const { catalog, allowedInstances } = input
  const runtime = role === 'lead' ? catalog.runtimeMode : input.childRuntimeMode ?? catalog.runtimeMode
  const { rule, scope } = preference(input.policies, role)
  const independent = rule.independent ?? (role === 'review')
  const selection = input.pick && acceptsPick(input.intent, scope, role) ? input.pick : input.selected
  const requested = target(input, rule, selection)
  const { ref } = requested
  const origin = Object.hasOwn(rule, 'alias') ? 'alias'
    : Object.hasOwn(originText, rule.source) ? rule.source : 'explicit'
  const candidates = []
  const allowed = id => (allowedInstances == null || allowedInstances.includes(id)) &&
    input.access?.[id] !== 'none'
  // Inherited settings describe only their own model. Never infer constraints
  // from an instance outside the caller's allowed set.
  const inherited = origin === 'currentThread' || origin === 'projectDefault'
  const filterOptions = !inherited && ref && allowed(ref.instanceId) && Object.keys(ref.options ?? {}).length > 0
  let provider, issue
  for (const item of catalog.providers) {
    const id = item.providerInstanceId
    if (!allowed(id)) continue
    const problem = capabilityIssue(item, role, leadId, runtime)
    if (id === ref?.instanceId) {
      provider = item
      issue = problem
    }
    if (!problem && input.access?.[id] !== 'summary') {
      for (const model of item.models) {
        if (filterOptions && optionIssue(model, ref.options)) continue
        candidates.push({ instanceId: id, model: model.id })
      }
    }
  }
  const access = ref && allowed(ref.instanceId) && Object.hasOwn(input.access ?? {}, ref.instanceId)
    ? input.access[ref.instanceId] : 'unknown'
  const result = { role, scope, origin, independent, candidates, selected: null, access }
  if (role !== 'lead' && (input.limits?.maxConcurrentChildren === 0 ||
      (role === 'review' && input.limits?.maxReviewRounds === 0))) {
    return { ...result, candidates: [], ...blocked('LIMIT_REACHED', '当前上限不允许新增此角色的任务。') }
  }
  if (requested.status) return { ...result, ...requested }
  if (!allowed(ref.instanceId)) {
    return { ...result, ...blocked('INSTANCE_NOT_ALLOWED', '当前授权范围不包含目标实例，请重新选择。') }
  }
  if (!catalog.providers.length) {
    return { ...result, ...ask('CATALOG_ABSENT', '当前环境没有返回任何实例，请先在 T3 核实目录。') }
  }
  if (!provider) issue = blocked('INSTANCE_NOT_FOUND', '当前环境找不到目标实例，请核对实例标识。')
  const outcome = issue ?? selectionIssue(provider, ref) ??
    (access === 'summary'
      ? ask('ISOLATION_REQUIRED', '仅授权摘要。必须先核实历史、工具和工作区隔离，禁止直接交接项目。')
      : boundary(role, input.currentThread, ref, independent))
  if (outcome.status === 'planned') {
    result.selected = { instanceId: ref.instanceId, model: ref.model, options: { ...ref.options } }
    outcome.reason = originText[origin] + outcome.reason
    if (role === 'lead' && scope === 'request' && outcome.code !== 'LEAD_CURRENT') {
      outcome.reason += '仅本次换模也可能改变线程后续设置，请先确认影响。'
    }
    if (!provider.runtimeModes || !runtime) outcome.reason += '权限模式兼容性待核实。'
  }
  if (filterOptions) outcome.reason += '候选仅列出兼容本次显式选项的模型。'
  return { ...result, ...outcome }
}

/** Resolve a normalized preview request without mutating the caller or the host. */
export function resolvePolicy(input) {
  const lead = resolveRole(input, 'lead')
  const leadId = lead.selected?.instanceId
  const roles = {
    lead,
    implement: resolveRole(input, 'implement', leadId),
    review: resolveRole(input, 'review', leadId),
  }
  const states = Object.values(roles).map(role => role.status)
  const status = states.includes('blocked') ? 'blocked'
    : states.includes('needs_input') ? 'needs_input' : 'planned'
  return { status, roles }
}
