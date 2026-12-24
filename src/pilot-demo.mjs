import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { board } from './board.mjs'
import { runHost } from './host.mjs'
import { identify } from './projects.mjs'
import { openStore, write } from './store.mjs'
import { installTaskSchema } from './task-store.mjs'
import { runTask } from './tasks.mjs'
import { pathKey } from './workspace.mjs'

const fixture = 'examples/host-fixture.json'
const criterion = '装盒数量与清单总数一致'

// Recalculate from the fixture itself, independently of the simulated review.
function checkCount(brief) {
  const match = /每盒装 (\d+) 枚图钉，(\d+) 盒共 (\d+) 枚/u.exec(brief)
  if (!match) throw new Error('离线示例缺少图钉装盒数量。')
  const [each, boxes, total] = match.slice(1).map(Number)
  if (![each, boxes, total].every(n => Number.isSafeInteger(n) && n > 0) || each * boxes !== total) {
    throw new Error('离线示例的图钉数量核对失败。')
  }
  return `${each} × ${boxes} = ${total}`
}

function rehearse(db, ctx, sample, batch, missingModel) {
  const task = message => runTask(db, ctx, message)
  const start = task({ v: 1, op: 'request.start', operationId: 'start-' + batch,
    input: { goal: `核对第 ${batch} 批图钉的装盒数量`, paths: [fixture], criteria: [criterion] } })
  const { requestId, artifact } = start
  const policy = { ...sample.policy, requestId }
  let revision = start.revision
  function apply(op, operationId, input, envelope) {
    const message = { v: 1, op, requestId, operationId, expectedRevision: revision, input }
    const result = envelope ? runHost(db, ctx, policy, { message, ...envelope }) : task(message)
    revision = result.revision
    return result
  }

  const calculation = checkCount(sample.brief)
  const summary = `本地工具实测通过，${calculation} 枚`
  apply('evidence.add', 'count', {
    artifact, criterion, kind: 'tool', command: 'checkCount(sample.brief)', exitCode: 0,
    location: 'src/pilot-demo.mjs', summary,
  })

  // Each batch has its own task, worker and run. Never execute the returned action.
  const dispatchId = 'review'
  const { clientRequestId } = apply('host.dispatch', dispatchId, {
    step: '模拟审查', attempt: 1, role: 'review', artifact, brief: sample.brief,
  }, { snapshot: sample.snapshot, destination: sample.destination })
  const taskId = sample.receipt.taskId + '-' + batch
  const ids = { taskId, childNodeId: taskId, childThreadId: sample.receipt.childThreadId + '-' + batch,
    childRunId: sample.receipt.childRunId + '-' + batch }
  const { attempt: bound } = apply('host.bind', 'bind', { dispatchId, clientRequestId },
    { receipt: { ...sample.receipt, ...ids } })
  if (bound.state !== 'running' || bound.actual !== null) {
    throw new Error('离线示例的启动回执无法确认执行状态。')
  }
  const receipt = { ...sample.final, ...ids, latestTerminalRunId: ids.childRunId }
  if (missingModel) receipt.executedModel = null
  const { attempt, verification } = apply('host.observe', 'observe', { dispatchId }, { receipt })

  if (missingModel) {
    const { delivery } = task({ v: 1, op: 'delivery.check', requestId })
    if (verification !== 'unverified' || attempt.state !== 'unknown' || attempt.actual !== null ||
        delivery.ready || !delivery.blockers.some(b => b.code === 'EFFECT_UNKNOWN')) {
      throw new Error('离线示例未能拦截缺少实际模型的回执。')
    }
    const next = '核实原回执中的实际执行模型，确认前不重复派工'
    apply('request.checkpoint', 'pending', {
      done: [summary], pending: ['模拟回执缺少实际执行模型'], locations: [fixture], next,
      report: {
        stage: '实际模型待核实',
        agents: [
          { id: 'main', state: 'active', work: '核对模拟回执，暂缓交付' },
          { id: 'review', role: '模拟审查', state: 'blocked', work: '已收到完成回执，实际执行模型未核实' },
        ],
        handoff: { to: 'main', task: next },
      },
    })
    return { requestId, attemptId: bound.id, checkedAt: bound.updated }
  }

  if (verification !== 'confirmed' || attempt.state !== 'succeeded' ||
      receipt.summary !== `计算正确。${calculation}。`) {
    throw new Error('离线示例的模拟审查回执未通过核实。')
  }
  apply('evidence.add', 'verdict', {
    artifact, criterion, kind: 'review', attemptId: attempt.id, passed: true, location: fixture,
    summary: '模拟审查通过，结论来自虚构回执，未调用真实模型',
  })
  apply('request.finish', 'finish', {
    artifact, stopped: true, result: '装盒数量核对通过。工具在本地实测，审查使用模拟回执。',
  })
}

export function pilotDemo() {
  const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
  const sample = JSON.parse(readFileSync(new URL('../' + fixture, import.meta.url), 'utf8'))
  sample.destination.project.workspaceRoot = root
  const db = openStore(':memory:')
  try {
    write(db, () => {
      installTaskSchema(db)
      db.exec('PRAGMA user_version=4')
      // Keep board discovery inside the demo, independent of local instructions.
      db.prepare('INSERT INTO managed_trees(folder,root) VALUES (?,?)').run(pathKey(root), root)
    })
    const project = identify(db, { root, identity: null, repository: null }).tag
    const ctx = { root, project, owner: sample.policy.controllerId, userId: 'fixture-user' }
    rehearse(db, ctx, sample, 1, false)
    const pending = rehearse(db, ctx, sample, 2, true)
    const { data } = board(db, { root, selected: project })
    data.projects = data.projects.map(({ id, open }) => ({ id, open, name: '示例工程 · 图钉清点（离线演练）' }))
    // Simulate a disconnected feed. Only the earlier running observation
    // supplies a last-known time. There is no live model or new host query.
    const job = data.tasks.find(item => item.id === pending.requestId)
    const review = job.bot.attempts.find(item => item.id === pending.attemptId)
    review.live = { state: 'unavailable', model: null, checkedAt: pending.checkedAt }
    return data
  } finally {
    db.close()
  }
}
