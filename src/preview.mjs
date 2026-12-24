import { normalizeRequest } from './request.mjs'
import { resolvePolicy, capabilityIssue, acceptsPick } from './policy.mjs'
import { normalizeSelection } from './catalog.mjs'
import { checkPreviewFields } from './model-fields.mjs'

const roleNames = { lead: '主控', implement: '编码', review: '审查' }
const scopeNames = { request: '本次任务', thread: '当前线程', project: '当前项目', global: '全局' }

function visibleProviders(input) {
  const allowed = input.allowedInstances && new Set(input.allowedInstances)
  return input.catalog.providers.filter(p => (!allowed || allowed.has(p.providerInstanceId)) &&
    input.access[p.providerInstanceId] !== 'none')
}

// Keep the public list small. It contains no host IDs beyond the requested
// environment and stable provider/model identifiers. Never echo host constraints.
function listing(input, lead) {
  const { runtimeMode } = input.catalog
  return visibleProviders(input).map(p => {
    const leadIssue = capabilityIssue(p, 'lead', null, runtimeMode)
    const childIssue = capabilityIssue(p, 'review', lead, runtimeMode)
    const availability = p.omittedModels ? 'partial' : p.models.length ? 'listed' : 'empty'
    return {
      instanceId: p.providerInstanceId,
      name: p.displayName,
      models: p.models.map(m => ({ id: m.id, label: m.label, optionNames: m.options.map(o => o.id) })),
      omittedModels: p.omittedModels,
      availability,
      access: Object.hasOwn(input.access, p.providerInstanceId) ? input.access[p.providerInstanceId] : 'unknown',
      leadRestriction: leadIssue?.code ?? null,
      childRestriction: childIssue?.code ?? null,
      restriction: (leadIssue ?? childIssue)?.reason ?? null,
    }
  })
}

function noticesFor(input, roles) {
  const result = []
  if (input.intent) {
    for (const role of Object.keys(input.intent.roles)) {
      const effective = roles[role].scope
      if (effective !== input.intent.scope) {
        result.push(roleNames[role] + '采用' + scopeNames[effective] + '的设置，优先于指令中的' +
          scopeNames[input.intent.scope] + '设置。')
      }
    }
  }
  if (Object.values(roles).some(r => r.selected && r.access === 'unknown')) {
    result.push('目录只描述能力，资料范围尚未确认。实际派工前须核对授权。')
  }
  if (visibleProviders(input).some(p => p.omittedModels > 0)) {
    result.push('目录只列出部分模型，未显示的目标需要在 T3 中核实。')
  }
  if (input.limits.maxConcurrentChildren === 1) result.push('并发上限为 1，编码与审查需依次进行。')
  return result
}

// A provider and a model can both contain '/'. Match the complete pair and
// reject ambiguous or truncated names rather than guessing a delimiter.
export function pickModel(input, pick) {
  const matches = []
  for (const p of input.catalog.providers) {
    for (const model of p.models) {
      if (p.providerInstanceId + '/' + model.id === pick) {
        matches.push({ instanceId: p.providerInstanceId, model: model.id })
      }
    }
  }
  if (matches.length > 1) throw new TypeError('组合标识有歧义，请在 JSON 中分别指定实例和模型。')
  if (matches.length) return normalizeSelection(matches[0])
  const fields = pick.split('/')
  if (fields.length !== 2 || !fields.every(Boolean)) throw new TypeError('请使用目录中完整的 实例标识/模型标识。')
  return normalizeSelection({ instanceId: fields[0], model: fields[1] })
}

/** @param {import('./contracts.d.ts').Request} request */
export function preview(request, { example = false, models = false, pick, childRuntimeMode } = {}) {
  const input = normalizeRequest(request)
  if (childRuntimeMode !== undefined) input.childRuntimeMode = childRuntimeMode
  if (pick !== undefined) input.pick = pickModel(input, pick)
  checkPreviewFields(input, visibleProviders(input), models)
  const { roles, status } = resolvePolicy(input)
  if (pick !== undefined && !Object.values(roles).some(item =>
    item.origin === 'selected' && acceptsPick(input.intent, item.scope, item.role))) {
    throw new TypeError('--pick 没有绑定到生效的角色。请指明用途，例如“这次用我选的模型审查”。')
  }
  const response = {
    v: 1, op: 'policy.resolve', preview: true, executed: false, example,
    environmentId: input.catalog.environmentId, status, roles,
    limits: input.limits, notices: noticesFor(input, roles),
  }
  if (models) response.providers = listing(input, roles.lead.selected?.instanceId)
  return response
}
