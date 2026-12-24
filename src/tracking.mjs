import { list, text } from './store.mjs'

const agentStates = ['active', 'waiting', 'blocked', 'done', 'planned', 'stopped']
const actions = {
  start: '已取得写入权', queued: '需求已排队', grant: '已取得写入权', checkpoint: '已保存进度',
  hold: '等待你确认', resume: '恢复工作', takeover: '已移交主控', finish: '已交付', cancel: '已取消',
}

// A report replaces the roster as a unit. It describes the real plan and
// never schedules agents, guesses the next role or imposes a fixed sequence.
export function normalizeReport(input) {
  const stage = text(input?.stage, '当前阶段 stage', 100)
  const source = input.agents ?? []
  if (!Array.isArray(source)) throw new Error('agents 需要智能体数组')
  const ids = new Set()
  const agents = source.map(agent => {
    const id = text(agent.id, '智能体代号 id', 90)
    if (ids.has(id) || id === 'user') throw new Error('智能体代号重复或使用了保留名称 user')
    ids.add(id)
    if (!agentStates.includes(agent.state)) throw new Error(`${id} 的状态应为 ${agentStates.join('、')} 中的一项`)
    const role = id === 'main' ? '主控' : text(agent.role, '智能体角色 role', 60)
    const entry = {
      id, role, name: agent.name ? text(agent.name, '智能体名称', 80) : role,
      state: agent.state, work: text(agent.work, '当前工作 work', 400),
    }
    if (agent.threadId && id !== 'main') entry.threadId = text(agent.threadId, 'T3 线程标识', 200)
    return entry
  })
  let handoff = null
  if (input.handoff != null) {
    const { to, task, when } = input.handoff
    const recipients = list(Array.isArray(to) ? to : [to], '接手人')
    if (!recipients.length || recipients.some(id => id !== 'user' && id !== 'main' && !ids.has(id))) {
      throw new Error('接手人须为 main、user 或本次分工中已列出的智能体代号')
    }
    handoff = {
      to: recipients, task: text(task, '交接任务 task', 400),
      when: when ? text(when, '交接条件', 300) : null,
    }
  }
  return { stage, agents, handoff }
}

export function lastReport(db, requestId) {
  // A new controller must reassess the roster. A newer, text-only checkpoint
  // may change the next action without naming a recipient.
  const row = db.prepare(`SELECT report,created,revision FROM activity
    WHERE request=? AND (report IS NOT NULL OR action='takeover') ORDER BY revision DESC LIMIT 1`).get(requestId)
  if (!row?.report) return null
  const report = JSON.parse(row.report)
  const newer = db.prepare(`SELECT 1 FROM activity WHERE request=? AND revision>? AND action='checkpoint' LIMIT 1`)
    .get(requestId, row.revision)
  if (newer) report.handoff = null
  return { ...report, at: row.created, revision: row.revision }
}

export function logActivity(db, row, action, input = {}) {
  let payload
  if (action === 'report') payload = input
  if (['start', 'queued', 'checkpoint'].includes(action)) payload = input.report
  const report = payload === undefined ? null : normalizeReport(payload)
  let detail = ''
  switch (action) {
    case 'report':
      if (!report) throw new Error('请提供分工和当前进度')
      detail = report.agents.filter(agent => agent.state === 'active')
        .map(agent => agent.name + ' · ' + agent.work).join(' / ')
      break
    case 'checkpoint':
      detail = input.done.at(-1) || input.next
      break
    case 'hold':
    case 'cancel':
      detail = input.reason
      break
    case 'takeover':
    case 'resume':
      detail = input.checked
      break
    case 'finish':
      detail = input.result
      break
  }
  if (report?.handoff) {
    const names = report.handoff.to.map(id => {
      if (id === 'user') return '你'
      return report.agents.find(agent => agent.id === id)?.name ?? '主控'
    })
    detail = [detail, '下一步交给' + names.join('、') + ' · ' + report.handoff.task].filter(Boolean).join('。')
  }
  db.prepare(`INSERT INTO activity(request,revision,action,label,detail,report,created)
    VALUES (?,?,?,?,?,?,?)`).run(row.id, row.revision, action, report?.stage ?? actions[action],
      detail.slice(0, 700), report && JSON.stringify(report), row.updated)
}
