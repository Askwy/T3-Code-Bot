const states = {
  queued: '排队中', active: '可处理', waiting: '待答复', completed: '已交付', cancelled: '已取消',
}
const checks = {
  passed: '已验证', missing: '缺少当前证据', failed: '验证失败', stale: '需重验',
  pending_gap: '缺口待确认', accepted_gap: '已接受缺口',
}
const safeLine = value => String(value).replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/gu, ' ')
const heading = entry => [states[entry.state], '修订 ' + entry.revision, entry.requestId].join(' · ')

export function showTasks(entries) {
  if (!entries.length) return 'bot · 当前项目没有登记的任务。'
  return ['bot · 当前项目任务，按最近更新排序', ...entries.map(item =>
    heading(item) + '\n  ' + safeLine(item.goal) + (item.openAttempts ? ' · 待核实 ' + item.openAttempts + ' 项执行' : '')
  )].join('\n\n')
}

export function showStatus(result) {
  const lines = ['bot · ' + safeLine(result.goal), heading(result)]
  if (!result.mine) lines.push('当前会话不是任务所有者，只能查看状态或核实后接管。')
  if (result.state === 'queued') lines.push('前方有 ' + result.ahead + ' 项重叠需求。')
  if (result.artifactError) lines.push('暂时无法读取成果，仍可核对执行记录。')
  else lines.push('当前版本  ' + result.artifact)
  if (result.outcome?.artifact) {
    lines.push('交付版本  ' + result.outcome.artifact)
    if (result.changedSinceDelivery) lines.push('文件在交付后已有变化，原验收结果只对应交付版本。')
  }
  if (result.progress) lines.push('检查点  ' + safeLine(result.progress.next))
  if (result.pendingMerge) lines.push('自动整合待核实  ' + safeLine(result.pendingMerge.mergeId) + ' · ' + result.pendingMerge.commit)
  if (result.pendingSwitch) lines.push('待核对模型切换  ' + safeLine(result.pendingSwitch.planId))
  if (result.needsNewDecision) lines.push('主控已移交。旧问题失效，需要重新提问。')
  for (const item of result.decisions.filter(d => d.state === 'open')) {
    lines.push('待答问题  ' + safeLine(item.question), '问题编号  ' + item.id, '可选答案  ' + item.choices.map(safeLine).join(' / '))
  }
  for (const item of result.recovery) {
    lines.push('待核实  ' + item.step + ' · ' + item.state + ' · ' + item.attemptId,
      '  先核对执行者和工作现场，不能直接重发。')
  }
  lines.push('验收项  ' + result.criteria.map(safeLine).join(' / '),
    '执行记录 ' + result.attempts.length + ' 条 · 证据 ' + result.evidence.length + ' 条')
  if (result.outcome) lines.push('结果  ' + safeLine(result.outcome.result ?? result.outcome.reason))
  return lines.join('\n')
}

export function showCheck(result) {
  const { delivery } = result
  const label = result.state === 'completed' ? '已交付，以下按当前文件核对'
    : result.state === 'cancelled' ? '需求已取消'
    : delivery.ready ? '验收条件满足，尚未交付' : '当前不可交付'
  return [
    'bot · ' + label,
    heading(result),
    ...delivery.items.map(i => '  ' + safeLine(i.criterion) + ' · ' + checks[i.status]),
    ...delivery.blockers.map(b => '  - ' + safeLine(b.message) + (b.criterion ? ' · ' + safeLine(b.criterion) : '')),
  ].join('\n')
}
