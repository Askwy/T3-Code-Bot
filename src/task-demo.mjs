import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { openStore, write } from './store.mjs'
import { identify } from './projects.mjs'
import { installTaskSchema } from './task-store.mjs'
import { runTask } from './tasks.mjs'
import { preview } from './preview.mjs'

// Exercise the same transaction paths as the real CLI. No provider, network,
// installed database or temporary project is required, even for the receipt.
export function demoTasks(json) {
  const db = openStore(':memory:')
  try {
    write(db, () => {
      installTaskSchema(db)
      db.exec('PRAGMA user_version=4')
    })
    const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
    const project = identify(db, { root, identity: null, repository: null }).tag
    const ctx = { project, root, owner: 'demo-controller', userId: 'demo-user' }
    const send = message => runTask(db, ctx, message)
    const path = 'examples/demo.json'
    const criterion = '示例分工只预览，不执行'
    const start = { v: 1, op: 'request.start', operationId: 'demo-start',
      input: { goal: '验证离线预览', paths: [path], criteria: [criterion] } }
    const first = send(start)
    const { requestId, artifact } = first
    let revision = first.revision
    function apply(op, operationId, input) {
      const result = send({ v: 1, requestId, expectedRevision: revision, op, operationId, input })
      revision = result.revision
      return result
    }

    const retry = send(start)
    const reserve = { v: 1, op: 'attempt.reserve', requestId, operationId: 'demo-reserve',
      expectedRevision: revision, input: { step: 'check', attempt: 1, artifact } }
    const claim = send(reserve)
    revision = claim.revision
    const repeated = send(reserve)
    const attemptId = claim.attempt.id
    apply('attempt.record', 'demo-lost', { attemptId, state: 'unknown', summary: '演示回执丢失' })
    const pending = send({ v: 1, op: 'request.status', requestId }).recovery
    apply('attempt.record', 'demo-checked', { attemptId, state: 'not_sent', checked: '演示没有发送任何任务' })
    const choices = ['继续', '停止']
    const before = apply('decision.open', 'question-1', { question: '要检查默认模型吗？', choices })
    const current = apply('decision.open', 'question-2', { question: '要检查三个角色吗？', choices })
    let refused = false
    try {
      apply('decision.answer', 'late', { decisionId: before.decision.id, answer: '继续' })
    } catch (error) {
      if (error.code !== 'DECISION_STALE') throw error
      refused = true
    }
    apply('decision.answer', 'reply', { decisionId: current.decision.id, answer: '继续' })
    const sample = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
    const plan = preview(sample, { example: true })
    const ok = plan.status === 'planned' && plan.preview && !plan.executed && Object.keys(plan.roles).length === 3
    apply('evidence.add', 'proof', { kind: 'tool', artifact, criterion, summary: '核对预览状态和三个角色',
      command: 'preview(demo.json)', location: 'src/task-demo.mjs', exitCode: ok ? 0 : 1 })
    const { delivery } = send({ v: 1, op: 'delivery.check', requestId })
    if (!retry.reused || retry.requestId !== requestId || !claim.mayDispatch || repeated.mayDispatch ||
        !refused || pending[0]?.next !== 'verify_effect' || !delivery.ready) {
      throw new Error('任务演练未通过，请检查执行、确认和证据记录。')
    }
    const done = apply('request.finish', 'done', { artifact, result: '离线预览核对完成', stopped: true })
    if (json) return { example: true, storage: 'memory', executed: false, state: done.state,
      deduplicated: retry.reused, duplicateDispatch: repeated.mayDispatch, recovery: pending[0].next,
      staleAnswerRejected: refused, verified: delivery.verified, revision: done.revision }
    return [
      'bot · 任务演练 · 仅使用内存',
      '',
      '1  重复提交两次，只登记一项需求。',
      '2  同一步骤只发放一次执行许可，重发没有获得第二次许可。',
      '3  模拟丢失回执，先核实是否已发送，未自动重试。',
      '4  拒绝上轮问题的迟到答复，只接受当前问题的选择。',
      '5  实测本地示例分工，三个角色均只预览。验收完成，已释放写入权。',
      '',
      '本次演练没有调用模型、写入项目或修改已有任务库。',
    ].join('\n')
  } finally {
    db.close()
  }
}
