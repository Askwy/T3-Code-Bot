import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { snapshotArtifact } from '../src/artifacts.mjs'
import { snapshot } from '../src/panel.mjs'
import { pilotDemo } from '../src/pilot-demo.mjs'

const root = new URL('../', import.meta.url)
const directory = realpathSync.native(fileURLToPath(root))
const sample = JSON.parse(readFileSync(new URL('examples/host-fixture.json', root), 'utf8'))

test('试点面板 · 两批独立演练分别交付和阻塞，工具实测与模拟审查分开标注', () => {
  const data = pilotDemo()
  assert.equal(data.projects.length, 1)
  assert.equal(data.projects[0].id, data.selected)
  assert.match(data.projects[0].name, /^示例工程 · /)
  assert.equal(data.projects[0].open, 1)
  assert.deepEqual(data.tasks.map(job => job.state), ['active', 'completed'])
  const [active, done] = data.tasks
  assert.notEqual(active.id, done.id)
  assert.notEqual(active.goal, done.goal)
  assert.match(done.verified.join(' '), /本地工具实测.*4 × 3 = 12/)
  assert.match(done.result, /模拟回执/)
  assert.ok(done.agents.some(agent => agent.state === 'done' && /模拟审查.*未调用真实模型/.test(agent.work)))
  assert.equal(done.next, null)
  assert.ok(active.agents.some(agent => agent.state === 'blocked'))
  assert.match(active.stage, /实际模型待核实/)
  assert.deepEqual(active.next.to, ['main'])
  assert.match(active.next.task, /核实.*实际执行模型.*不重复派工/)
  assert.doesNotMatch(JSON.stringify(active), /模拟审查通过/)
})

test('试点面板 · 只有完整回执能确认实际模型并关联审查证据，缺失时保留阻塞与核对时间', () => {
  const [active, done] = pilotDemo().tasks.map(job => job.bot)
  const { instanceId, model } = sample.snapshot.selected
  for (const job of [active, done]) {
    assert.equal(job.attempts.length, 1)
    const [review] = job.attempts
    assert.equal(review.channel, 't3')
    assert.equal(review.role, 'review')
    assert.equal(review.requested, instanceId + ' / ' + model)
    assert.ok(Number.isFinite(Date.parse(review.updated)))
    assert.deepEqual(job.criteria[0].evidenceIds, job.evidence.map(e => e.id))
  }
  assert.equal(done.holdsWrite, false)
  assert.deepEqual(done.blockers, [])
  assert.equal(done.attempts[0].state, 'succeeded')
  assert.equal(done.attempts[0].verification, 'confirmed')
  assert.equal(done.attempts[0].actual, done.attempts[0].requested)
  assert.equal(done.criteria[0].status, 'passed')
  assert.deepEqual(done.evidence.map(e => e.kind), ['tool', 'review'])
  assert.ok(done.evidence.every(e => e.passed))
  assert.match(done.evidence[1].summary, /模拟审查.*未调用真实模型/)
  assert.equal(done.deliveredArtifact, snapshotArtifact(directory, ['examples/host-fixture.json']).artifact)
  assert.equal(active.holdsWrite, true)
  assert.match(active.blockers.join(' '), /待核实/)
  assert.equal(active.attempts[0].state, 'unknown')
  assert.equal(active.attempts[0].verification, 'unverified')
  assert.equal(active.attempts[0].actual, null)
  const { live, updated } = active.attempts[0]
  assert.equal(live.state, 'unavailable')
  assert.equal(live.model, null)
  assert.ok(Date.parse(live.checkedAt) <= Date.parse(updated))
  assert.equal(active.criteria[0].status, 'recorded')
  assert.deepEqual(active.evidence.map(e => e.kind), ['tool'])
  assert.equal(active.deliveredArtifact, null)
})

test('试点面板 · 快照原样保留任务投影，展示数据不含本机目录、身份、原始回执或命令', () => {
  const data = pilotDemo()
  const encoded = JSON.stringify(data)
  assert.doesNotMatch(encoded, /"(?:path|root|workspaceRoot|identity|userId|owner|controllerId|threadId|workerId|taskId|childRunId|hostRunId|clientRequestId|command|args)":/i)
  for (const value of [
    directory, sample.policy.controllerId, sample.policy.projectId, 'fixture-user',
    sample.receipt.taskId, sample.receipt.childThreadId, sample.receipt.childRunId,
    sample.brief, sample.final.summary, 'checkCount(', 'delegate_task', 't3_thread_send',
  ]) assert.ok(!encoded.includes(JSON.stringify(value).slice(1, -1)), value)
  const html = snapshot(data)
  const payload = JSON.parse(html.match(/id="initial">([\s\S]+?)<\/script>/)[1])
  assert.equal(payload.demo, false)
  assert.equal(payload.data.selected, data.selected)
  assert.deepEqual(payload.data.tasks, JSON.parse(encoded).tasks)
})

test('试点面板 · 工作目录不同且禁止写入、子进程和联网时，重复调用仍各自使用新内存库', () => {
  const program = [
    "import { registerHooks } from 'node:module'",
    "const deny = () => process.exit(97)",
    "globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny",
    "const network = new Set(['net', 'tls', 'dns', 'dgram', 'http', 'https', 'http2'])",
    "registerHooks({ resolve(id, ctx, next) {",
    "  if (network.has(id.replace(/^node:/, '').split('/')[0])) deny()",
    "  return next(id, ctx)",
    "}})",
    "const { pilotDemo } = await import('../src/pilot-demo.mjs')",
    "console.log(JSON.stringify([pilotDemo(), pilotDemo()]))",
  ].join('\n')
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + directory, '--disable-warning=ExperimentalWarning',
    '--input-type=module', '-e', program,
  ], {
    cwd: new URL('examples/', root), encoding: 'utf8', windowsHide: true, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, DYNAMIC_DEV_HOME: 'host-fixture.json',
      T3CODE_HOME: 'host-fixture.json', T3CODE_THREAD_ID: 'unrelated-session' },
  })
  assert.ifError(result.error)
  assert.notEqual(result.status, 97, '演练尝试联网')
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!result.stdout.includes('unrelated-session'))
  const [first, second] = JSON.parse(result.stdout)
  assert.notEqual(first.selected, second.selected)
  assert.deepEqual(second.tasks.map(job => job.state), ['active', 'completed'])
  assert.ok(second.tasks.every(job => !first.tasks.some(old => old.id === job.id)))
})
