import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { demoHost } from '../src/host-demo.mjs'

const fixture = JSON.parse(readFileSync(new URL('../examples/host-fixture.json', import.meta.url), 'utf8'))

function privateFieldsAbsent(output) {
  for (const value of [
    fixture.brief, fixture.final.summary, fixture.receipt.taskId, fixture.receipt.childThreadId,
    fixture.policy.controllerId, fixture.policy.projectId, 'delegate_task', 't3_thread_send',
    'clientRequestId', 'operationId', 'workspaceRoot', 'requestId', 'childRunId',
  ]) assert.ok(!output.includes(value))
}

test('宿主演练 · 审查授权和重复投递通过本地验收，结果只报告模拟事实', () => {
  const result = demoHost(true)
  assert.equal(result.example, true)
  assert.equal(result.executed, false)
  assert.equal(result.storage, 'memory')
  assert.equal(result.simulatedReceipts, true)
  assert.equal(result.state, 'completed')
  assert.equal(result.attemptCount, 1)
  assert.equal(result.duplicateDispatch, false)
  assert.equal(result.recoveryDispatch, false)
  assert.equal(result.modelMatched, true)
  assert.equal(result.localChecks, 1)
  assert.ok(!Object.hasOwn(result, 'action'))
  privateFieldsAbsent(JSON.stringify(result))
  assert.deepEqual(demoHost(true), result)
})

test('宿主演练 · 中文示例区分生成和真实调用，不输出可执行内容', () => {
  const text = demoHost(false)
  assert.equal(typeof text, 'string')
  assert.match(text, /^bot .*离线/)
  assert.match(text, /模拟回执/)
  assert.match(text, /重复/)
  assert.match(text, /未调用.*模型/)
  assert.match(text, /本地验收/)
  privateFieldsAbsent(text)
})
