import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { openStore, write } from './store.mjs'
import { installTaskSchema } from './task-store.mjs'
import { identify } from './projects.mjs'
import { runTask } from './tasks.mjs'
import { runHost, recoverHost } from './host.mjs'

function check(ok) {
  if (!ok) throw new Error('宿主演练未通过，请核对离线样例和本机任务记录。')
}

// Exercise the production journal and host adapter without executing actions.
// Only the local consistency checks are evidence. Both host receipts are fixtures.
export function demoHost(json = false) {
  const db = openStore(':memory:')
  try {
    write(db, () => {
      installTaskSchema(db)
      db.exec('PRAGMA user_version=4')
    })
    const root = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
    const path = 'examples/host-fixture.json'
    const sample = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'))
    const project = identify(db, { root, identity: null, repository: null }).tag
    const ctx = { project, root, owner: 'fixture-lead', userId: 'fixture-user' }
    const task = message => runTask(db, ctx, message)
    const criterion = '本地核对派工防重和模拟回执'
    const first = task({ v: 1, op: 'request.start', operationId: 'start',
      input: { goal: '演练跨实例审查', criteria: [criterion], paths: [path] } })
    const { requestId, artifact } = first
    const policy = { ...sample.policy, requestId }
    const host = envelope => runHost(db, ctx, policy, envelope)
    const message = (op, operationId, expectedRevision, input) =>
      ({ v: 1, op, requestId, operationId, expectedRevision, input })

    const dispatchId = 'review-1'
    sample.destination.project.workspaceRoot = root
    const request = {
      snapshot: sample.snapshot, destination: sample.destination,
      message: message('host.dispatch', dispatchId, first.revision, {
        step: 'review', attempt: 1, role: 'review', artifact, brief: sample.brief,
      }),
    }
    const grant = host(request)
    const { action, clientRequestId } = grant
    const chosen = sample.snapshot.selected
    check(grant.mayDispatch && !grant.reused && action?.method === 'delegate_task' &&
      action.args.role === 'review' && action.args.clientRequestId === clientRequestId &&
      action.args.target.providerInstanceId === chosen.instanceId && action.args.target.model === chosen.model &&
      isDeepStrictEqual(grant.attempt.requested, chosen) &&
      sample.snapshot.thread.modelSelection.instanceId !== chosen.instanceId)

    const duplicate = host(request)
    const recovery = recoverHost(db, ctx, requestId)
    check(duplicate.reused && !duplicate.action && !duplicate.mayDispatch &&
      duplicate.attempt.id === grant.attempt.id && !recovery.mayDispatch && !recovery.action &&
      recovery.attempts.length === 1 && recovery.attempts[0].attemptId === grant.attempt.id)
    const started = host({
      message: message('host.bind', 'bind', grant.revision, { dispatchId, clientRequestId }),
      receipt: sample.receipt,
    })
    check(started.attempt.state === 'running' && started.attempt.actual === null && !started.action)
    const finished = host({
      message: message('host.observe', 'observe', started.revision, { dispatchId }),
      receipt: sample.final,
    })
    const modelMatched = isDeepStrictEqual(finished.attempt.actual, chosen)
    check(modelMatched && finished.verification === 'confirmed' && finished.attempt.state === 'succeeded' &&
      finished.attempt.id === grant.attempt.id && !finished.action)

    const proof = task(message('evidence.add', 'proof', finished.revision, {
      artifact, criterion, kind: 'tool', command: 'demoHost()', exitCode: 0,
      location: 'src/host-demo.mjs', summary: '离线动作去重和模拟回执一致性检查通过',
    }))
    const { delivery } = task({ v: 1, op: 'delivery.check', requestId })
    check(delivery.ready && delivery.verified.length === 1)
    const done = task(message('request.finish', 'finish', proof.revision, {
      artifact, result: '完成本地验收，未发送任务', stopped: true,
    }))
    check(done.state === 'completed')
    if (json) return {
      example: true, storage: 'memory', executed: false, simulatedReceipts: true, state: done.state,
      attemptCount: recovery.attempts.length, duplicateDispatch: duplicate.mayDispatch,
      recoveryDispatch: recovery.mayDispatch, modelMatched, localChecks: delivery.verified.length,
    }
    return [
      'bot · 跨实例审查 · 离线演练',
      '1  核对样例授权和目标工程，主控保持不变，审查使用另一实例。',
      '2  生成一次派工动作。重复提交和恢复查询都没有再次生成动作。',
      '3  使用模拟回执核对任务和执行者，最终模型与所选模型一致。',
      '4  本地验收通过，已释放演练任务的写入权。',
      '',
      '全程使用内存，未调用 T3 或真实模型，也未修改配置。',
    ].join('\n')
  } finally {
    db.close()
  }
}
