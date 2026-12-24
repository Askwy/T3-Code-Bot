import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { checkPreviousThread } from '../src/workspace.mjs'

const owner = '00000000-0000-4000-8000-000000000001'
const idle = { threadId: owner, projectId: 'demo', status: 'idle', activeRunId: null, pendingRequestCount: 0 }
const response = thread => ({ status: 0, stdout: JSON.stringify({ thread }) })

// Intercept the named ESM import, with no real launcher, account or home in scope.
function fakeHost(t) {
  const env = process.env
  process.env = {
    T3CODE_THREAD_ID: 'new-owner', T3CODE_HOME: 'fixture-home',
    T3CODE_CLI_PATH: path.join(import.meta.dirname, 'fixture-t3.exe'),
  }
  const command = t.mock.method(childProcess, 'spawnSync', () => response(idle))
  syncBuiltinESMExports()
  t.after(() => {
    process.env = env
    command.mock.restore()
    syncBuiltinESMExports()
  })
  return {
    command,
    read(fields) {
      command.mock.mockImplementation(() => response({ ...idle, ...fields }))
      return checkPreviousThread(owner)
    },
  }
}

test('接管只接受明确的空闲或结束状态，且必须核实无运行、无待处理请求', t => {
  const { read } = fakeHost(t)
  for (const status of ['idle', 'completed', 'stopped', 'interrupted', 'cancelled', 'failed']) {
    assert.equal(read({ status }), 'inactive', status)
  }
  for (const status of ['unknown', 'unavailable', '', ' ', 'future-state', 'IDLE', ' idle ', null, undefined, 0, ['idle']]) {
    assert.equal(read({ status }), 'unknown', String(status))
    assert.equal(read({ status, activeRunId: undefined, pendingRequestCount: undefined }), 'unknown')
  }
})

test('活动或待处理证据优先于结束、未知及不完整的状态，直接拒绝接管', t => {
  const { read } = fakeHost(t)
  for (const status of ['preparing', 'queued', 'starting', 'running', 'waiting', 'active', 'pending']) {
    assert.throws(() => read({ status }), /活动任务或待处理请求/, status)
  }
  for (const status of ['completed', 'unknown', undefined]) {
    assert.throws(() => read({ status, activeRunId: 'run-1', pendingRequestCount: undefined }), /活动任务/)
    assert.throws(() => read({ status, activeRunId: undefined, pendingRequestCount: 1 }), /待处理请求/)
  }
})

test('字段缺失、类型错误或线程身份不符时不推断空闲', t => {
  const { read } = fakeHost(t)
  for (const activeRunId of [undefined, '', ' ', false, 0, {}, []]) {
    assert.equal(read({ activeRunId }), 'unknown')
  }
  for (const pendingRequestCount of [undefined, null, false, '0', -1, 0.5, {}]) {
    assert.equal(read({ pendingRequestCount }), 'unknown')
  }
  for (const projectId of [undefined, null, ' ', 1, {}]) {
    assert.equal(read({ projectId }), 'unknown')
  }
  assert.equal(read({ threadId: 'someone-else' }), 'unknown')
  assert.equal(read({ threadId: undefined }), 'unknown')
})

test('查询失败、超时、输出损坏或缺少线程均要求核实', t => {
  const { command } = fakeHost(t)
  for (const result of [
    { ...response(idle), status: 1 }, { ...response(idle), error: new Error('fixture timeout') },
    { status: null }, { status: 0, stdout: '{' }, response(null), response(undefined),
  ]) {
    command.mock.mockImplementation(() => result)
    assert.equal(checkPreviousThread(owner), 'unknown')
  }
  command.mock.mockImplementation(() => { throw new Error('fixture failure') })
  assert.equal(checkPreviousThread(owner), 'unknown')
})

test('历史主控不可传入命令选项，合法标识作为单个参数保留', t => {
  const { command } = fakeHost(t)
  for (const invalid of ['--help', '-o', '--base-dir=other', '-', '', 'a b', 'a\n', '../id', 'a'.repeat(201), null, ['id']]) {
    assert.equal(checkPreviousThread(invalid), 'unknown')
  }
  assert.equal(command.mock.callCount(), 0)
  for (const id of [owner, '_local:ab.cd-12', 'thread:delegated-task:command%3Amcp%3Aid', 'a'.repeat(200)]) {
    command.mock.mockImplementation(() => response({ ...idle, threadId: id }))
    assert.equal(checkPreviousThread(id), 'inactive')
    const [binary, args] = command.mock.calls.at(-1).arguments
    assert.equal(binary, process.env.T3CODE_CLI_PATH)
    assert.deepEqual(args, ['thread', 'show', id, '--messages', '0', '--json', '--base-dir', 'fixture-home'])
  }
})

test('纯本地模式维持 undefined 且不查询宿主', t => {
  const { command } = fakeHost(t)
  delete process.env.T3CODE_THREAD_ID
  assert.equal(checkPreviousThread(owner), undefined)
  assert.equal(checkPreviousThread('--help'), undefined)
  assert.equal(command.mock.callCount(), 0)
})
