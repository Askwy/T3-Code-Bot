const roleNames = { lead: '主控', implement: '编码', review: '审查' }
const states = { planned: '已拟定', needs_input: '待选择或核实', blocked: '存在阻塞' }
const scopes = {
  request: '本次任务', thread: '当前线程', project: '当前项目', global: '全局', default: '默认规则',
}
const origins = {
  currentThread: '沿用当前线程', projectDefault: '项目默认模型', alias: '模型别名',
  selected: '用户所选模型', explicit: '直接指定',
}
const accessLevels = {
  summary: '资料仅限摘要', project: '可用项目资料', none: '禁止传递资料', unknown: '资料范围待核实',
}
const maxCandidates = 5

function label(labels, key) {
  if (typeof key !== 'string' || !Object.hasOwn(labels, key)) {
    throw new TypeError('无法识别预览结果中的分类。')
  }
  return labels[key]
}

function line(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)) {
    throw new TypeError('预览文字必须为非空单行文本。')
  }
  return value
}

function modelName(ref) {
  return '实例 ' + line(ref.instanceId) + ' · 模型 ' + line(ref.model)
}

function formatRole(name, role) {
  const { status, scope, origin, access, candidates, reason } = role
  const planned = status === 'planned' && role.selected != null
  const target = planned ? modelName(role.selected) : '未选定'
  const count = candidates.length ? candidates.length + ' 个候选' : '暂无候选'
  const lines = [
    name + ' · ' + label(states, status) + ' · ' + target,
    '  ' + [label(scopes, scope), label(origins, origin), label(accessLevels, access), count].join(' · '),
    '  ' + line(reason),
  ]
  if (!planned) {
    for (const ref of candidates.slice(0, maxCandidates)) lines.push('  - ' + modelName(ref))
    if (candidates.length > maxCandidates) {
      lines.push('  另有 ' + (candidates.length - maxCandidates) + ' 个候选未显示。')
    }
  }
  return lines.join('\n')
}

/** Render only explicit, user-facing fields from an offline preview. */
export function formatPreview(result) {
  if (result?.preview !== true || result.executed === true) throw new TypeError('只支持未执行的预览结果。')
  const header = ['bot · 模型分工 · 只读预览']
  if (result.example) header.push('示例数据，不代表真实环境或模型可用性。')
  header.push('环境 ' + line(result.environmentId) + ' · 分工' + label(states, result.status))
  header.push('未切换模型、未派工、未修改配置。实际运行待验证。')
  const sections = [header.join('\n')]
  for (const [key, name] of Object.entries(roleNames)) {
    sections.push(formatRole(name, result.roles[key]))
  }
  if (result.notices.length) {
    sections.push(['注意事项', ...result.notices.map(note => '  - ' + line(note))].join('\n'))
  }
  return sections.join('\n\n')
}
