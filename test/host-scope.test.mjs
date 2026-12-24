import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { verifyDestination } from '../src/host-scope.mjs'

const secret = 'PRIVATE-host-log'
const model = '["example-provider","engine"]'
const runtimeMode = 'approval-required'

function folders(t) {
  const parent = realpathSync.native(tmpdir())
  const home = mkdtempSync(path.join(parent, 'bot-scope-'))
  const root = path.join(home, 'PRIVATE-项目 1')
  const other = root + '-other'
  const sub = path.join(root, 'worktree')
  const created = []
  t.after(() => {
    assert.equal(path.dirname(home), parent)
    for (const [dir, prior] of created.reverse()) {
      assert.equal(realpathSync.native(dir), dir)
      const current = lstatSync(dir, { bigint: true })
      assert.ok(current.isDirectory() && !current.isSymbolicLink())
      assert.equal(current.dev, prior.dev)
      assert.equal(current.ino, prior.ino)
      rmdirSync(dir)
    }
  })
  for (const dir of [home, root, other, sub]) {
    if (dir !== home) mkdirSync(dir)
    created.push([dir, lstatSync(dir, { bigint: true })])
  }
  return { home, root, other, sub }
}

function example(root, route = 'thread') {
  const policy = { route, environmentId: 'local', projectId: 'project', threadId: 'worker' }
  const requested = { instanceId: 'lab', model, options: { fast: false, effort: 'low' } }
  const host = {
    environmentId: 'local', logs: [secret],
    project: { id: 'project', workspaceRoot: root, trackedFolders: [{ path: root }], name: secret },
    thread: {
      projectId: 'project', threadId: 'worker', parentThreadId: null, worktreePath: null,
      providerInstanceId: 'lab', model, runtimeMode, status: 'idle', activeRunId: null,
      pendingRequestCount: 0, runCount: 0, itemCount: 0, messages: [secret],
    },
    selection: {
      threadId: 'worker', runtimeMode,
      modelSelection: { providerInstanceId: 'lab', model, options: [
        { id: 'effort', value: 'low' }, { id: 'fast', value: false },
      ] },
    },
  }
  return { root, policy, host, requested }
}

function verify({ root, policy, host, requested }) {
  return verifyDestination(root, policy, host, requested)
}

function deny(input, code) {
  assert.throws(() => verify(input), error => {
    assert.ok(error instanceof Error)
    assert.match(error.code, /^[A-Z_]+$/)
    if (code) assert.equal(error.code, code)
    assert.match(error.message, /\p{Script=Han}/u)
    assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE-|bot-scope-/)
    assert.equal(error.cause, undefined)
    return true
  })
}

test('按字面核对实例、模型和布尔参数，支持两种选项格式且只返回绑定', t => {
  const { root } = folders(t)
  const input = example(root)
  const before = structuredClone(input)
  assert.deepEqual(verify(input), input.policy)
  assert.deepEqual(input, before)
  const { project, thread, selection } = input.host
  delete project.trackedFolders
  delete thread.worktreePath
  project.workspaceRoot = root + path.sep
  selection.modelSelection = structuredClone(input.requested)
  input.requested.options = before.host.selection.modelSelection.options
  assert.deepEqual(verify(input), input.policy)
  project.trackedFolders = []
  thread.worktreePath = root
  if (process.platform === 'win32') project.workspaceRoot = root.replaceAll('\\', '/')
  assert.deepEqual(verify(input), input.policy)
})

test('委派允许主控忙碌且选型不同，必须独立绑定主控身份', t => {
  const { root } = folders(t)
  const input = example(root, 'delegate')
  input.requested = { instanceId: 'remote', model: 'writer', options: {} }
  Object.assign(input.host.thread, { status: 'running', activeRunId: 'lead-run', itemCount: 15, runCount: 3 })
  const binding = { ...input.policy }
  assert.deepEqual(verify(input), binding)
  delete input.policy.threadId
  deny(input, 'INVALID_DESTINATION')
  input.policy.controllerThreadId = binding.threadId
  assert.deepEqual(verify(input), binding)
  input.host.thread.threadId = input.host.selection.threadId = 'other-lead'
  deny(input, 'THREAD_MISMATCH')
  input.policy.threadId = 'other-lead'
  deny(input, 'THREAD_MISMATCH')
})

test('按主控绑定核对身份和授权根目录，独立线程不能指回主控', t => {
  const { root, other } = folders(t)
  for (const route of ['delegate', 'thread']) {
    const input = example(root, route)
    const lead = route === 'delegate' ? input.policy.threadId : 'lead'
    Object.assign(input.policy, { controllerId: lead, controllerThreadId: lead, workspaceRoot: root })
    assert.deepEqual(verify(input), example(root, route).policy)
    input.policy.workspaceRoot = other
    deny(input, 'WORKSPACE_MISMATCH')
    input.policy.workspaceRoot = root
    input.policy.controllerThreadId = route === 'delegate' ? 'different' : input.policy.threadId
    deny(input, 'THREAD_MISMATCH')
    delete input.policy.controllerThreadId
    input.policy.controllerId = route === 'delegate' ? 'different' : input.policy.threadId
    deny(input, 'THREAD_MISMATCH')
  }
})

test('换模时受信适配器可单独核对目标线程，原任务所有者保持不变', t => {
  const { root } = folders(t)
  const input = example(root)
  const owner = 'original-lead'
  Object.assign(input.policy, { route: 'delegate', controllerId: owner, controllerThreadId: input.policy.threadId,
    allowSwitch: true, workspaceRoot: root })
  Object.assign(input.host.thread, { status: 'running', activeRunId: 'run-1', itemCount: 2, runCount: 1 })
  assert.deepEqual(verify(input), example(root, 'delegate').policy)
  assert.equal(input.policy.controllerId, owner)
  input.host.selection.threadId = owner
  deny(input, 'THREAD_MISMATCH')
})

test('任一路由都拒绝错环境、错项目、错线程、子线程和只读线程', t => {
  const { root } = folders(t)
  for (const route of ['thread', 'delegate']) {
    for (const [section, changes, code] of [
      ['host', { environmentId: 'other' }, 'ENVIRONMENT_MISMATCH'],
      ['project', { environmentId: 'other' }, 'ENVIRONMENT_MISMATCH'],
      ['thread', { environmentId: 'other' }, 'ENVIRONMENT_MISMATCH'],
      ['selection', { environmentId: 'other' }, 'ENVIRONMENT_MISMATCH'],
      ['project', { id: 'other' }, 'PROJECT_MISMATCH'],
      ['project', { archivedAt: 'archived' }, 'PROJECT_MISMATCH'],
      ['project', { deletedAt: 'deleted' }, 'PROJECT_MISMATCH'],
      ['thread', { projectId: 'other' }, 'PROJECT_MISMATCH'],
      ['selection', { projectId: 'other' }, 'PROJECT_MISMATCH'],
      ['thread', { threadId: 'other' }, 'THREAD_MISMATCH'],
      ['selection', { threadId: 'other' }, 'THREAD_MISMATCH'],
      ['thread', { parentThreadId: 'parent' }, 'THREAD_NOT_ISOLATED'],
      ['thread', { parentThreadId: undefined }, 'THREAD_NOT_ISOLATED'],
      ['thread', { relationshipToParent: 'child' }, 'THREAD_NOT_ISOLATED'],
      ['thread', { delegatedFrom: {} }, 'THREAD_NOT_ISOLATED'],
      ['thread', { readOnly: true }, 'THREAD_NOT_ISOLATED'],
      ['thread', { archived: true }, 'THREAD_NOT_ISOLATED'],
      ['thread', { archivedAt: 'archived' }, 'THREAD_NOT_ISOLATED'],
      ['thread', { deletedAt: 'deleted' }, 'THREAD_NOT_ISOLATED'],
    ]) {
      const input = example(root, route)
      Object.assign(section === 'host' ? input.host : input.host[section], changes)
      deny(input, code)
    }
  }
})

test('绑定必须指向同一本机目录，不接受父目录、子目录、同前缀工程或附加跟踪目录', t => {
  const { home, root, other, sub } = folders(t)
  for (const route of ['thread', 'delegate']) {
    for (const dir of [home, other, sub, 'relative', '', root + path.sep + 'missing', import.meta.filename,
      root + '\0', path.parse(root).root, sub + path.sep + '..', null]) {
      const input = example(root, route)
      input.host.project.workspaceRoot = dir
      deny(input, 'WORKSPACE_MISMATCH')
      input.host.project.workspaceRoot = root
      input.host.project.trackedFolders = [{ path: dir }]
      deny(input, 'TRACKED_FOLDERS_MISMATCH')
      if (dir != null) {
        delete input.host.project.trackedFolders
        input.host.thread.worktreePath = dir
        deny(input, 'WORKTREE_MISMATCH')
      }
    }
    for (const list of [null, {}, [root], Array(1), [{ path: root }, { path: sub }], [{ path: other }]]) {
      const input = example(root, route)
      input.host.project.trackedFolders = list
      deny(input)
    }
  }
  for (const dir of [import.meta.filename, path.join(root, 'PRIVATE-missing'), path.parse(root).root, '.']) {
    deny(example(dir), 'WORKSPACE_MISMATCH')
  }
})

test('真实路径核对拒绝链接根和借助链接伪装的工作树', t => {
  const { home, root, other } = folders(t)
  const alias = path.join(home, 'PRIVATE-link')
  symlinkSync(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    deny(example(alias), 'WORKSPACE_MISMATCH')
    const input = example(root)
    input.host.thread.worktreePath = alias
    deny(input, 'WORKTREE_MISMATCH')
    input.host.project.workspaceRoot = alias
    deny(input, 'WORKSPACE_MISMATCH')
  } finally {
    assert.equal(realpathSync.native(path.dirname(alias)), home)
    assert.ok(lstatSync(alias).isSymbolicLink())
    assert.equal(realpathSync.native(alias), other)
    unlinkSync(alias)
  }
})

test('空闲结论需无活动回合、审批、问题、等待和后台任务，隔离上下文也不能绕过', t => {
  const { root } = folders(t)
  for (const patch of [
    { status: 'running' }, { status: 'queued' }, { status: 'waiting' }, { status: 'unknown' },
    { status: undefined }, { activeRunId: 'run' }, { activeRunId: undefined }, { activeRunId: '' },
    { pendingRequestCount: 1 }, { pendingRequestCount: '0' }, { pendingRequestCount: undefined },
    { pendingBackgroundTasks: [secret] }, { pendingBackgroundTasks: {} }, { pendingApproval: {} },
    { pendingQuestionRequestIds: ['request'] }, { blockedOnThreadWait: true },
    { hasPendingChildRuns: true }, { hasPendingQuestion: true },
    { waitTimedOut: true }, { workState: 'working' }, { workState: 'waiting_for_children' },
  ]) {
    const input = example(root)
    input.policy.freshContext = true
    Object.assign(input.host.thread, patch)
    deny(input, 'THREAD_BUSY')
  }
})

test('任一历史信号均需本次策略明确 freshContext，不能用允许历史、宿主声明或字符串代替', t => {
  const { root } = folders(t)
  for (const history of [{ runCount: 1 }, { itemCount: 1 }, { latestRunId: 'prior' }, { status: 'completed' }]) {
    const input = example(root)
    Object.assign(input.host.thread, { pendingBackgroundTasks: [],
      pendingQuestionRequestIds: [], freshContext: true, ...history })
    input.policy.allowHistory = true
    deny(input, 'FRESH_CONTEXT_REQUIRED')
    input.policy.freshContext = false
    deny(input, 'FRESH_CONTEXT_REQUIRED')
    input.policy.freshContext = 'true'
    deny(input)
    input.policy.freshContext = true
    assert.deepEqual(verify(input), example(root).policy)
  }
  for (const key of ['runCount', 'itemCount']) {
    for (const count of [undefined, null, '0', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const input = example(root)
      input.host.thread[key] = count
      deny(input)
    }
  }
})

test('配置、回读、请求分别核对实例和精确模型，区分布尔值、缺项、多项和重复参数', t => {
  const { root } = folders(t)
  for (const patch of [
    { providerInstanceId: 'LAB' }, { model: 'engine' }, { options: { fast: 'false', effort: 'low' } },
    { options: { fast: false } }, { options: { fast: false, effort: 'low', extra: false } },
    { options: [{ id: 'fast', value: true }, { id: 'fast', value: false }, { id: 'effort', value: 'low' }] },
    { instanceId: 'different' }, { options: { fast: 0 } }, { options: [null] }, { options: Array(2) },
  ]) {
    const input = example(root)
    Object.assign(input.host.selection.modelSelection, patch)
    deny(input)
  }
  for (const patch of [{ providerInstanceId: 'other' }, { model: '["example-provider", "engine"]' }]) {
    const input = example(root)
    Object.assign(input.host.thread, patch)
    deny(input, 'SELECTION_MISMATCH')
  }
  for (const route of ['delegate', 'thread']) {
    for (const requested of [null, {}, { model }, { instanceId: 'lab', model, options: { bad: 4 } }]) {
      deny({ ...example(root, route), requested }, 'INVALID_SELECTION')
    }
  }
})

test('权限模式缺失、未知、配置冲突及授权不符均拒绝', t => {
  const { root } = folders(t)
  for (const mode of [undefined, null, 'unknown', 'full-access']) {
    const input = example(root)
    input.host.selection.runtimeMode = mode
    deny(input, 'RUNTIME_MISMATCH')
    input.host.thread.runtimeMode = mode
    input.policy.runtimeMode = runtimeMode
    deny(input, 'RUNTIME_MISMATCH')
  }
})

test('授权不能从同一份快照自证，错误不泄露目录、配置、原始日志或底层异常', t => {
  const { root } = folders(t)
  for (const patch of [
    { route: 'launch' }, { projectId: '' }, { environmentId: ' local' },
    { threadId: undefined }, { threadId: root }, { controllerThreadId: 'worker' },
  ]) {
    const input = example(root)
    Object.assign(input.policy, patch)
    deny(input)
  }
  let calls = 0
  const trap = () => { calls++; throw new Error(secret) }
  const input = example(root)
  Object.defineProperty(input.host, 'logs', { get: trap })
  assert.deepEqual(verify(input), input.policy)
  Object.defineProperty(input.host.thread, 'activeRunId', { get: trap })
  deny(input, 'INVALID_DESTINATION')
  for (const section of ['thread', 'project', 'selection']) {
    const value = example(root)
    value.host[section] = new Proxy({}, { get: trap, getPrototypeOf: trap })
    deny(value, 'INVALID_DESTINATION')
  }
  const bad = example(root)
  bad.host.selection.modelSelection.options[0] = new Proxy({}, { getOwnPropertyDescriptor: trap })
  deny(bad, 'INVALID_SELECTION')
  assert.equal(calls, 0)
})
