import { parseArgs, isDeepStrictEqual } from 'node:util'
import { normalizeRequest } from './request.mjs'
import { preview, pickModel } from './preview.mjs'
import { applyPreferences, loadPreferences } from './preferences.mjs'
import { validatePreferenceRule, writePreference } from './preference-store.mjs'
import { fail } from './task-store.mjs'

const roles = { lead: '主控', implement: '编码', review: '审查' }
const scopes = { request: '本次', thread: '当前线程', project: '当前项目', global: '当前环境全局', default: '默认' }
const help = `bot use · 选择模型

  bot use demo                                  查看虚构示例的分工
  bot use review --from demo                     查看审查候选
  bot use 审查 kite/glide-1 --from demo           预览本次改选
  bot use review kite/glide-1 --from demo --prefs 目录 --save
  bot use review reset --from demo --prefs 目录 --save

角色可用 lead、implement、review 或主控、编码、审查。
目标可用 实例/模型、@别名、selected、current、default 或 reset。
也可分别传 --instance 标识 --model 标识。用 --option effort=low 指定参数，可重复。
--from 指定请求文件、demo 或 -（标准输入）。使用 T3 快照另加 --t3。
--prefs 指定工程外已存在的个人目录。--root 默认为当前目录。
--scope 可选 request、thread、project、global。默认临时预览，保存默认用 project。
--save 才写入偏好，可用 --revision 核对这一层的旧版本。request 不能保存。
--json 输出结构化结果。选型不会切换现有 T3 线程，也不会派工或扩大授权。`

function invalid() {
  fail('INVALID_ARGUMENT', '请使用 bot use --help 核对角色、模型、目录和选项。')
}

function parse(args) {
  const options = Object.fromEntries(['from', 'scope', 'prefs', 'root', 'revision', 'instance', 'model', 'options']
    .map(key => [key, { type: 'string' }]))
  for (const key of ['t3', 'save', 'json']) options[key] = { type: 'boolean' }
  options.option = { type: 'string', multiple: true }
  options.help = { type: 'boolean', short: 'h' }
  let parsed
  try { parsed = parseArgs({ args, options, tokens: true, strict: true, allowPositionals: true }) }
  catch { invalid() }
  const { values: flags, positionals: parts, tokens } = parsed
  if (flags.help || !args.length) return { help: true }
  const names = tokens.filter(t => t.kind === 'option' && t.name !== 'option').map(t => t.name)
  if (new Set(names).size !== names.length || parts.length > 2 ||
      Object.values(flags).some(v => typeof v === 'string' && (!v.trim() || v.trim() !== v))) invalid()
  if (parts[0] === 'demo') {
    if (parts.length !== 1 || flags.from) invalid()
    flags.from = 'demo'
    parts.length = 0
  }
  const [name, target] = parts
  if (flags.option) {
    if (flags.options) invalid()
    const values = Object.create(null)
    for (const option of flags.option) {
      const split = option.indexOf('=')
      const key = option.slice(0, split), value = option.slice(split + 1)
      if (split < 1 || !value || Object.hasOwn(values, key)) invalid()
      values[key] = value === 'true' ? true : value === 'false' ? false : value
    }
    flags.options = JSON.stringify(values)
  }
  const role = Object.keys(roles).find(k => k === name || roles[k] === name)
  const pair = !!(flags.instance || flags.model)
  const editing = pair || target !== undefined
  const scope = flags.scope ?? (flags.save || target === 'reset' ? 'project' : 'request')
  if ((name !== undefined && !role) || (editing && !role) || (flags.t3 && flags.from === 'demo') ||
      (pair && (!flags.instance || !flags.model || target !== undefined)) ||
      (flags.options && (['current', 'default', 'reset', 'selected'].includes(target) || target?.startsWith('@'))) ||
      (flags.root && !flags.prefs) || (!editing && (flags.save || flags.options || flags.scope)) ||
      !['request', 'project', 'thread', 'global'].includes(scope) ||
      (flags.save && (!flags.prefs || scope === 'request')) ||
      (target === 'reset' && (!flags.prefs || scope === 'request')) ||
      (flags.revision && (!flags.save || !/^(?:0|[1-9]\d*)$/u.test(flags.revision) ||
        !Number.isSafeInteger(Number(flags.revision))))) invalid()
  return { ...flags, from: flags.from ?? '-', scope, role, editing, target, pair }
}

function choice(flags, input) {
  const { target, options } = flags
  if (['current', 'default', 'reset'].includes(target)) {
    return target === 'reset' ? null : { source: target === 'current' ? 'currentThread' : 'projectDefault' }
  }
  let rule
  if (flags.pair) rule = { instanceId: flags.instance, model: flags.model, options: {} }
  else if (target === 'selected' || target.startsWith('@')) {
    const alias = target.slice(1)
    rule = target === 'selected' ? input.selected : Object.hasOwn(input.aliases, alias) && input.aliases[alias]
    if (!rule) fail('SELECTION_REQUIRED', '没有找到明确的选择或别名，请核对快照。')
  } else {
    rule = pickModel(input, target)
  }
  if (options) {
    try { rule = { ...rule, options: JSON.parse(options) } }
    catch { invalid() }
  }
  return validatePreferenceRule(rule)
}

// A one-off command overrides exactly one role, preserving any sibling roles
// from natural-language input and every existing restriction and budget.
function oneOff(request, role, rule) {
  const { intent } = normalizeRequest(request)
  const policies = { ...request.policies }
  function merge(scope, additions) {
    const current = policies[scope]
    policies[scope] = { ...current, roles: { ...current?.roles, ...additions } }
  }
  if (intent) merge(intent.scope, intent.roles)
  merge('request', { [role]: rule })
  const result = { ...request, policies }
  delete result.prompt
  return result
}

function layerChange(policies, scope, role, rule) {
  const changed = { ...policies }
  const updated = { ...changed[scope]?.roles }
  if (rule === null) delete updated[role]
  else updated[role] = rule
  if (Object.keys(updated).length) changed[scope] = { roles: updated }
  else delete changed[scope]
  return changed
}

function plan(request, flags, settings, example) {
  const { role, scope, editing } = flags
  const input = normalizeRequest(request)
  const original = applyPreferences(request, settings.policies)
  const before = preview(original, { example })
  if (!editing) return { result: before }
  const rule = choice(flags, input)
  const direct = rule && preview(oneOff(original, role, rule), { example })
  const result = scope === 'request' ? direct :
    preview(applyPreferences(request, layerChange(settings.policies, scope, role, rule)), { example })
  const shadowed = !!rule && (result.roles[role].scope !== scope || (scope !== 'request' &&
    Object.hasOwn(input.policies[scope]?.roles ?? {}, role)))
  return { result, before: before.roles[role], proposed: direct?.roles[role] ?? null, rule, shadowed }
}

async function execute(flags, read, requestFrom) {
  const demo = flags.from === 'demo'
  const doc = read(demo ? new URL('../examples/demo.json', import.meta.url) : flags.from)
  if (demo) {
    // The original "bot demo" contains a request-scoped review assignment.
    // This exercise starts from the same catalog with no role preassigned.
    delete doc.prompt
    doc.policies.request.roles = {}
  }
  const request = await requestFrom(doc, flags)
  const { prefs, root, scope, role, editing } = flags
  const local = prefs ? loadPreferences(prefs, root, doc.environmentId) : null
  const settings = local?.settings ?? { policies: {}, revisions: null }
  if (editing && scope === 'thread' && !(local?.context.threadId ?? process.env.T3CODE_THREAD_ID)) {
    fail('PREFERENCE_THREAD_REQUIRED', '线程偏好需在对应的 T3 主对话中设置。')
  }
  const p = plan(request, flags, settings, demo || doc.environmentId === 'demo')
  const revision = settings.revisions?.[scope] ?? null
  let written = false, revisions = settings.revisions
  if (flags.save) {
    if (flags.revision !== undefined && Number(flags.revision) !== revision) {
      fail('PREFERENCE_REVISION_CONFLICT', '偏好修订号已变化，请重新读取后再修改。')
    }
    if (p.proposed && p.proposed.status !== 'planned') fail(p.proposed.code, p.proposed.reason)
    const old = settings.policies[scope]?.roles[role] ?? null
    if (!isDeepStrictEqual(old, p.rule)) {
      const updated = writePreference(prefs, local.context, { scope, role, rule: p.rule, expectedRevision: revision })
      revisions = updated.revisions
      written = true
    }
  }
  return {
    v: 1, op: 'model.use', executed: false, mayDispatch: false, action: null, example: p.result.example,
    role: role ?? null, scope: editing ? scope : null,
    change: !editing ? 'show' : p.rule === null ? 'reset' : 'select',
    save: !!flags.save, written, revisions, shadowed: !!p.shadowed,
    before: p.before ?? null, proposed: p.proposed ?? null, preview: p.result,
  }
}

function describe(ref) {
  if (!ref) return '未选定'
  const options = Object.entries(ref.options ?? {}).map(([key, value]) => key + '=' + JSON.stringify(value))
  const id = ref.instanceId.includes('/') || ref.model.includes('/')
    ? '实例 ' + ref.instanceId + ' · 模型 ' + ref.model : ref.instanceId + '/' + ref.model
  return id + (options.length ? '  ' + options.join('  ') : '')
}

function format(data) {
  const { role, preview: result, change, save, revisions, scope } = data
  const lines = ['bot · 模型选择' + (data.example ? ' · 虚构示例' : '')]
  if (change !== 'show') {
    const action = !save ? '预览' : data.written ? '已保存' : '无更改'
    const target = change === 'reset' ? '清除此层偏好' : describe(data.proposed.selected)
    lines.push([action, scopes[scope], roles[role], target].join(' · '))
    lines.push('调整前  ' + describe(data.before.selected))
    if (data.shadowed) lines.push('另有更优先的指定，本次仍采用下方的分工。')
    if (data.proposed?.status && data.proposed.status !== 'planned') lines.push(data.proposed.reason)
  }
  for (const [key, label] of Object.entries(roles)) {
    const item = result.roles[key]
    lines.push(label + '  ' + describe(item.selected) + '  ·  ' + scopes[item.scope])
    if (key === role || !item.selected || (key === 'lead' && item.code !== 'LEAD_CURRENT')) lines.push('  ' + item.reason)
    if (key === role && change === 'show') {
      lines.push('候选  ' + (item.candidates.map(describe).join('、') || '暂无'))
    }
  }
  if (revisions) lines.push('偏好版本  ' + Object.entries(revisions).map(([k, v]) => scopes[k] + ' ' + v).join('  '))
  lines.push(...result.notices, '未切换 T3 线程，未派工。')
  return lines.join('\n')
}

export async function runUseCommand(args, read, requestFrom) {
  try {
    const flags = parse(args)
    if (flags.help) return console.log(help)
    const data = await execute(flags, read, requestFrom)
    console.log(flags.json ? JSON.stringify(data, null, 2) : format(data))
  } catch (error) {
    const system = error.errno !== undefined || error.syscall || error.code?.startsWith('ERR_')
    const message = system ? '无法读取输入或偏好，请核对文件和目录。' : error.message
    const code = system ? 'PREFERENCE_IO' : error.code ?? 'INVALID_SELECTION'
    console.error(args.includes('--json') ? JSON.stringify({ error: code, message, action: null, executed: false,
      mayDispatch: false }) : 'bot · ' + message)
    process.exitCode = 2
  }
}
