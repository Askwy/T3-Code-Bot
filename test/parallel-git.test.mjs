import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { attestWorkspace, verifyCheckout } from '../src/worktree-approval.mjs'
import { executeWithHost, observeWithHost } from '../src/host-driver.mjs'
import { prepareCommit, mergeTarget } from '../src/merge-git.mjs'
import { boardTasks } from '../src/board-view.mjs'
import { budgetWarnings, summarizeUsage } from '../src/usage.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write as writeDb } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { mergeWithHost, previewParallel, recoverHost, runHost } from '../src/host.mjs'
import { gitBaseline, inspectIntegration, matchesIntegration } from '../src/parallel-git.mjs'

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = path.join(cwd, 'absent.gitconfig')
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.org', ...args],
  { cwd, env, windowsHide: true, timeout: 8000, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
}

function write(dir, name, body) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

function fixture(t) {
  const parent = fs.realpathSync.native(tmpdir())
  const temp = fs.mkdtempSync(path.join(parent, 'bot-merge-'))
  const stat = fs.lstatSync(temp, { bigint: true })
  t.after(() => {
    assert.equal(path.dirname(temp), parent)
    assert.match(path.basename(temp), /^bot-merge-[\w-]+$/)
    assert.equal(fs.realpathSync.native(temp), temp)
    const current = fs.lstatSync(temp, { bigint: true })
    assert.ok(current.isDirectory() && current.dev === stat.dev && current.ino === stat.ino)
    fs.rmSync(temp, { recursive: true, maxRetries: 3 })
  })
  const root = path.join(temp, '主 项目')
  git(temp, 'init', '-b', 'main', root)
  git(root, 'config', 'core.autocrlf', 'false')
  write(root, '公共页.txt', '初始\n')
  write(root, 'src/旧文件', '初始\n')
  write(root, '.gitignore', 'ignored.txt\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-m', 'base')
  const base = git(root, 'rev-parse', 'HEAD')
  const job = (worker, files, writes = Object.keys(files)) => {
    const worktree = path.join(temp, worker)
    git(root, 'worktree', 'add', '--detach', worktree, base)
    for (const [name, value] of Object.entries(files)) {
      if (value === null) fs.unlinkSync(path.join(worktree, name))
      else write(worktree, name, value)
    }
    git(worktree, 'add', '-Af')
    git(worktree, 'commit', '--allow-empty', '-m', worker)
    return { id: worker + '-1', worker, worktree, commit: git(worktree, 'rev-parse', 'HEAD'), writes }
  }
  return { temp, root, base, job, inspect: (...jobs) => inspectIntegration(root, { base, jobs }) }
}

function state(dir) {
  const index = git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
  return {
    head: git(dir, 'rev-parse', 'HEAD'), refs: git(dir, 'show-ref', '--heads'),
    index: fs.readFileSync(index), status: git(dir, 'status', '--porcelain=v1', '-z'),
  }
}

test('W01 两项任务修改同一文件且主目录有用户改动，保留索引、分支和用户内容', t => {
  const { root, job, inspect } = fixture(t)
  const a = job('阿泽', { '公共页.txt': '布局\n' })
  const b = job('阿青', { '公共页.txt': '逻辑\n' })
  write(root, '公共页.txt', '暂存内容\n')
  git(root, 'add', '公共页.txt')
  write(root, '公共页.txt', '尚未提交\n')
  write(root, '个人草稿', '不能覆盖')
  write(b.worktree, '未跟踪', '保留')
  const dirs = [root, a.worktree, b.worktree]
  const before = dirs.map(state)
  const result = inspect(a, b)
  assert.equal(result.ready, false)
  assert.equal(result.tree, null)
  for (const kind of ['overlap', 'merge']) {
    const conflict = result.conflicts.find(item => item.kind === kind)
    assert.equal(conflict.path, '公共页.txt')
    assert.deepEqual(conflict.workers, [a.worker, b.worker])
  }
  for (const name of ['公共页.txt', '个人草稿', '未跟踪']) {
    assert.ok(result.conflicts.some(item => ['dirty', 'untracked'].includes(item.kind) && item.path === name))
  }
  assert.deepEqual(dirs.map(state), before)
  assert.equal(fs.readFileSync(path.join(root, '公共页.txt'), 'utf8'), '尚未提交\n')
  assert.equal(fs.readFileSync(path.join(root, '个人草稿'), 'utf8'), '不能覆盖')
  assert.ok(!JSON.stringify(result).includes('尚未提交'))
})

test('三个独立工作区生成可取用的完整树，人工整合后仅干净的相同树能验收', t => {
  const { root, base, job, inspect } = fixture(t)
  const jobs = [
    job('甲', { 'src/旧文件': null, 'src/新 文件': '第一项\n' }, ['src']),
    job('乙', { '公共页.txt': '第二项\n' }),
    job('丙', { 'docs/help': '第三项\n' }),
  ]
  assert.equal(gitBaseline(root), base)
  const before = state(root)
  const result = inspect(...jobs)
  assert.deepEqual(result.conflicts, [])
  assert.equal(result.ready, true)
  assert.deepEqual(result.files, ['docs/help', 'src/新 文件', 'src/旧文件', '公共页.txt'].sort())
  assert.deepEqual(result.changes.map(item => item.commit), jobs.map(item => item.commit))
  assert.equal(git(root, 'cat-file', '-t', result.tree), 'tree')
  assert.equal(git(root, 'show', result.tree + ':src/新 文件'), '第一项')
  assert.deepEqual(state(root), before)
  assert.equal(matchesIntegration(root, result.tree), false)
  for (const item of jobs) git(root, 'merge', '--no-edit', '--no-ff', item.commit)
  assert.equal(matchesIntegration(root, result.tree), true)
  write(root, '新草稿', '未跟踪')
  assert.equal(matchesIntegration(root, result.tree), false)
  fs.unlinkSync(path.join(root, '新草稿'))
  git(root, 'update-index', '--assume-unchanged', '公共页.txt')
  write(root, '公共页.txt', '索引隐藏的用户修改')
  assert.equal(matchesIntegration(root, result.tree), false)
  git(root, 'update-index', '--no-assume-unchanged', '公共页.txt')
  git(root, 'add', '公共页.txt')
  assert.equal(matchesIntegration(root, result.tree), false)
  git(root, 'commit', '-m', 'new tree')
  assert.equal(matchesIntegration(root, result.tree), false)
})

test('核对目录边界、重命名两端、被忽略的同名文件、任务回执和真实基线', t => {
  const { root, base, job, inspect } = fixture(t)
  const a = job('甲', { 'src/旧文件': null, 'src2/新文件': '初始\n' }, ['src'])
  const b = job('乙', { 'ignored.txt': '新内容' }, ['src/另一个文件', 'ignored.txt'])
  write(root, 'ignored.txt', '用户已有的文件')
  const { conflicts } = inspect(a, b)
  assert.ok(conflicts.some(item => item.kind === 'overlap' && item.path === 'src/另一个文件'))
  assert.ok(conflicts.some(item => item.kind === 'scope' && item.path === 'src2/新文件'))
  assert.ok(conflicts.some(item => item.kind === 'occupied' && item.path === 'ignored.txt'))
  assert.ok(inspect({ ...a, writes: ['src2'] }).conflicts.some(item => item.path === 'src/旧文件'))
  assert.ok(inspect({ ...a, commit: b.commit }).conflicts.some(item => item.kind === 'head'))
  git(root, 'commit', '--allow-empty', '-m', 'main advanced')
  assert.ok(inspect(a).conflicts.some(item => item.kind === 'head'))
  const advanced = gitBaseline(root)
  assert.notEqual(advanced, base)
  assert.ok(inspectIntegration(root, { base: advanced, jobs: [a] }).conflicts.some(item => item.kind === 'base'))
})

test('拒绝跨仓、复用工作区、子目录、链接、非完整 SHA 和危险相对路径', t => {
  const { temp, root, job, inspect } = fixture(t)
  const a = job('甲', { '公共页.txt': '更改\n' })
  const foreign = path.join(temp, '其他仓库')
  git(temp, 'init', foreign)
  const alias = path.join(temp, '别名')
  fs.symlinkSync(a.worktree, alias, process.platform === 'win32' ? 'junction' : 'dir')
  for (const worktree of [foreign, root, alias, path.join(root, 'src'), '.']) {
    assert.throws(() => inspect({ ...a, worktree }))
  }
  assert.throws(() => inspect(a, { ...a, id: '重复' }))
  assert.throws(() => gitBaseline(path.join(root, 'src')))
  assert.throws(() => gitBaseline(alias))
  assert.equal(matchesIntegration(root, 'HEAD^{tree}'), false)
  for (const commit of ['HEAD', a.commit.slice(0, 8), '--help']) assert.throws(() => inspect({ ...a, commit }))
  for (const name of ['../上级', '.git/config', '/绝对路径', 'C:\\越界', 'src/CON']) {
    assert.throws(() => inspect({ ...a, writes: [name] }))
  }
  fs.linkSync(path.join(a.worktree, '公共页.txt'), path.join(temp, '硬链接'))
  assert.throws(() => inspect(a), /链接/)
  const blob = git(root, 'rev-parse', 'HEAD:公共页.txt')
  git(a.worktree, 'update-index', '--add', '--cacheinfo', '120000,' + blob + ',link')
  git(a.worktree, 'commit', '-m', 'symbolic link')
  const commit = git(a.worktree, 'rev-parse', 'HEAD')
  assert.throws(() => inspect({ ...a, commit, writes: ['link'] }), /符号链接/)
})

// Exercise the public host operations, real Git worktrees and the v4 evidence
// gate together. Only provider receipts are simulated.
function parallelFixture(t) {
  const { temp, root, base } = fixture(t)
  const sample = JSON.parse(fs.readFileSync(new URL('../examples/host-fixture.json', import.meta.url)))
  const db = openStore(':memory:')
  t.after(() => db.close())
  writeDb(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const project = identify(db, { root, identity: null, repository: null }).tag
  const ctx = { project, root, owner: sample.policy.controllerId, userId: 'offline' }
  const task = message => runTask(db, ctx, message)
  const paths = ['公共页.txt', 'src/旧文件']
  const { requestId } = task({ v: 1, op: 'request.start', operationId: 'start',
    input: { goal: '并行预览和布局', paths, criteria: ['公共组件'] } })
  const model = sample.snapshot.thread.modelSelection
  const jobs = paths.map((file, i) => ({ step: 'step' + i, writes: [file], model, after: [] }))
  const policy = { ...sample.policy, requestId, maxConcurrentChildren: 2, maxCalls: 4,
    parallel: { base, read: 'project', integrator: ctx.owner, jobs },
    warn: { project: { calls: 2 }, implement: { tokens: 200 } } }
  sample.destination.project.workspaceRoot = root
  const status = () => task({ v: 1, requestId, op: 'request.status' })
  const msg = (op, operationId, input) => ({ v: 1, op, operationId, input, requestId, expectedRevision: status().revision })
  const host = (op, id, input, rest) => {
    const message = msg(op, id, input)
    if (op === 'host.dispatch') {
      const current = { attached: false, branch: 'main', projectWorkspaceRoot: root, worktreePath: null }
      const list = { isRepo: true, isAtRepositoryRoot: true, refs: [{ name: 'main', current: true, worktreePath: root }] }
      const target = verifyCheckout(ctx, current, list)
      rest.destination.worktree = attestWorkspace(ctx, policy, message, current, list, target, rest.destination.worktree)
    }
    if (['host.bind','host.observe'].includes(op) && rest?.receipt?.worktreePath) {
      const r = rest.receipt
      const live = r.status === 'starting'
      rest.child = { thread: { threadId: r.childThreadId, projectId: policy.projectId, parentThreadId: ctx.owner,
        relationshipToParent: 'subagent', archived: false, runCount: 1, status: r.status, settled: !live,
        latestRunId: r.childRunId, activeRunId: live ? r.childRunId : null, pendingRequestCount: 0,
        model: r.model, providerInstanceId: r.providerInstanceId, worktreePath: r.worktreePath },
      recentRuns: [{ runId: r.childRunId, ordinal: 1, status: r.status, model: r.model,
        executedModel: r.executedModel, providerInstanceId: r.providerInstanceId }] }
    }
    return runHost(db, ctx, policy, { message, ...rest })
  }
  function dispatch(i, enforced = true) {
    const { step, writes } = jobs[i]
    return host('host.dispatch', 'job' + i, { step, attempt: 1, artifact: status().artifact, role: 'implement',
      brief: '修改本步骤的文件' }, { snapshot: sample.snapshot, destination: { ...sample.destination,
      worktree: { isolated: true, base, read: 'project', enforced, writes } } })
  }
  const dirs = paths.map((_, i) => path.join(temp, 'worker' + i))
  const make = i => {
    const worktree = dirs[i]
    if (gitBaseline(worktree) === base) {
      write(worktree, paths[i], '新版 ' + i + '\n')
      git(worktree, 'add', '--', paths[i])
      git(worktree, 'commit', '-m', '完成任务' + i)
    }
    return { worktree, commit: gitBaseline(worktree), base, step: jobs[i].step,
      dispatchId: 'job' + i, workerId: 'worker' + i, taskId: 'task' + i }
  }
  const reply = (i, final) => ({ ...(final ? sample.final : sample.receipt),
    worktreePath: dirs[i], ...(final && { headCommit: make(i).commit }),
    providerInstanceId: model.instanceId, model: model.model, executedModel: final ? model.model : null,
    taskId: 'task' + i, childThreadId: 'worker' + i, childRunId: 'run' + i, latestTerminalRunId: final ? 'run' + i : null })
  const bind = i => {
    const grant = dispatch(i)
    assert.equal(grant.action.args.isolation, 'worktree')
    assert.deepEqual(grant.workspace.writes, jobs[i].writes)
    git(root, 'worktree', 'add', '--detach', dirs[i], base)
    host('host.bind', 'bind' + i, { dispatchId: 'job' + i, clientRequestId: grant.clientRequestId }, { receipt: reply(i, false) })
    return grant
  }
  const observe = i => host('host.observe', 'result' + i, { dispatchId: 'job' + i }, { receipt: reply(i, true) })
  const check = () => task({ v: 1, requestId, op: 'delivery.check' }).delivery
  const evidence = (id, exitCode = 0, extra = {}) => task(msg('evidence.add', id, { kind: 'tool', criterion: '公共组件',
    artifact: status().artifact, summary: '运行本机检查', command: 'node --test', location: 'checks/' + id, exitCode, ...extra }))
  const board = () => boardTasks(db, ctx).find(r => r.id === requestId)
  return { root, db, ctx, sample, dirs, board, requestId, make, policy, dispatch, bind, status, observe, check, evidence, host, msg, reply,
    recover: () => recoverHost(db, ctx, requestId), task }
}

test('W02 · 独立任务预检、手工合并、再验收，旧证据和失败重测都不能提前交付', t => {
  const { root, db, ctx, requestId, recover, make, policy, dispatch, bind, status, observe, check, evidence, host, task, msg } = parallelFixture(t)
  assert.equal(previewParallel(db, ctx, policy, requestId).mayDispatch, false)
  assert.equal(dispatch(0, false).next, 'plan')
  const second = policy.parallel.jobs[1]
  second.after.push('step0')
  assert.throws(() => dispatch(1), { code: 'PARALLEL_BLOCKED' })
  second.after = []
  const writes = second.writes
  second.writes = policy.parallel.jobs[0].writes
  assert.throws(() => dispatch(0), /重叠/)
  second.writes = writes
  assert.equal(status().attempts.length, 0)
  bind(0)
  assert.throws(() => task(msg('attempt.reserve', 'side', { step: 'outside', role: 'implement',
    channel: 'local', attempt: 1, artifact: status().artifact })), { code: 'HOST_RECEIPT_REQUIRED' })
  bind(1)
  observe(1)
  observe(0)
  evidence('before')
  assert.equal(check().ready, false)
  assert.equal(recover().quality[0].delivered, null)
  policy.results = [make(0), make(1)]
  policy.results[0].workerId = 'other'
  assert.throws(() => host('host.integrate', 'merge', {}), /执行者/)
  policy.results[0].workerId = 'worker0'
  const real = policy.results[0].worktree
  assert.equal(recover().attempts[0].checkout.commit, policy.results[0].commit)
  const other = path.join(path.dirname(real), '同一提交的新检出')
  git(root, 'worktree', 'add', '--detach', other, policy.results[0].commit)
  policy.results[0].worktree = other
  assert.throws(() => host('host.integrate', 'wrong-worktree', {}), /偏离/)
  policy.results[0].worktree = real
  const { preview } = host('host.integrate', 'merge', {})
  assert.deepEqual(preview.conflicts, [])
  const accept = () => host('host.accept', 'accept', { previewId: 'merge', tree: preview.tree })
  assert.throws(accept, /目录树/)
  for (const { commit } of policy.results) git(root, 'merge', '--no-edit', '--no-ff', commit)
  evidence('before-accept')
  git(root, 'switch', '-c', 'same-tree')
  assert.throws(accept, { code: 'PARALLEL_BLOCKED' })
  git(root, 'switch', 'main')
  policy.environmentId = 'other'
  assert.throws(accept, { code: 'PARALLEL_BLOCKED' })
  policy.environmentId = 'demo'
  accept()
  assert.ok(check().blockers.some(b => b.code === 'RETEST_REQUIRED'))
  evidence('failed', 1)
  assert.ok(check().blockers.some(b => b.code === 'TOOL_FAILED'))
  const finish = () => task(msg('request.finish', 'done', { stopped: true, artifact: status().artifact, result: '整合完成' }))
  assert.throws(finish, { code: 'DELIVERY_BLOCKED' })
  assert.throws(() => evidence('unbound'), { code: 'NEW_ATTEMPT_REQUIRED' })
  const reserve = (n = 1) => task(msg('attempt.reserve', 'new-check-' + n, {
    step: 'test', role: 'other', channel: 'local', artifact: status().artifact, attempt: n }))
  const dirty = () => write(root, '.gitignore', '临时修改公共组件\n')
  const restore = () => write(root, '.gitignore', 'ignored.txt\n')
  dirty()
  assert.throws(reserve, { code: 'INTEGRATION_CHANGED' })
  restore()
  const { attempt, validatedTree } = reserve()
  assert.equal(validatedTree, preview.tree)
  const complete = (id = attempt.id) => task(msg('attempt.record', 'checked-' + id, { attemptId: id, state: 'succeeded', workerId: 'qa' }))
  dirty()
  assert.throws(complete, { code: 'INTEGRATION_CHANGED' })
  restore()
  assert.throws(() => complete(), { code: 'RETEST_REQUIRED' })
  // The rejected observation must survive a fresh operation ID and restoration.
  assert.throws(() => task(msg('attempt.record', 'late', { attemptId: attempt.id,
    state: 'succeeded', workerId: 'qa' })), { code: 'RETEST_REQUIRED' })
  task(msg('attempt.record', 'stop-old', { attemptId: attempt.id, state: 'failed', checked: '核实已停止' }))
  const run = n => {
    const id = reserve(n).attempt.id
    assert.equal(fs.readFileSync(path.join(root, '公共页.txt'), 'utf8'), '新版 0\n')
    assert.equal(fs.readFileSync(path.join(root, 'src/旧文件'), 'utf8'), '新版 1\n')
    assert.equal(complete(id).validatedTree, preview.tree)
    return id
  }
  const secondCheck = run(2)
  dirty()
  assert.throws(() => evidence('retest', 0, { attemptId: secondCheck }), { code: 'INTEGRATION_CHANGED' })
  restore()
  assert.throws(() => evidence('retest', 0, { attemptId: secondCheck }), { code: 'RETEST_REQUIRED' })
  const finalCheck = run(3)
  assert.equal(evidence('valid', 0, { attemptId: finalCheck }).validatedTree, preview.tree)
  assert.equal(check().ready, true)
  write(root, '额外改动', '用户文件')
  assert.throws(finish, { code: 'DELIVERY_BLOCKED' })
  fs.unlinkSync(path.join(root, '额外改动'))
  assert.equal(finish().state, 'completed')
  const history = recover().quality
  assert.equal(history.length, 2)
  assert.equal(history.find(v => v.current).failed.length, 1)
  assert.equal(history.find(v => v.current).delivered[0].status, 'passed')
  assert.equal(history.find(v => !v.current).delivered, null)
})

test('W01 · 同名本机步骤不能满足并行依赖', t => {
  const { policy, dispatch, task, msg, status } = parallelFixture(t)
  policy.parallel.jobs[1].after.push('step0')
  const { attempt } = task(msg('attempt.reserve', 'local', { step: 'step0', role: 'other',
    attempt: 1, channel: 'local', artifact: status().artifact }))
  task(msg('attempt.record', 'ok', { attemptId: attempt.id, state: 'succeeded', workerId: 'local' }))
  assert.throws(() => dispatch(1), /依赖步骤/)
})

test('W03 · 丢回执后仍可用真实运行回执绑定并请求停止，不提前结算', t => {
  const { root, policy, dispatch, reply, host, recover } = parallelFixture(t)
  const grant = dispatch(0)
  host('host.lost', 'lost', { dispatchId: 'job0' })
  const receipt = reply(0, false)
  git(root, 'worktree', 'add', '--detach', receipt.worktreePath, policy.parallel.base)
  host('host.bind', 'attach', { dispatchId: 'job0', clientRequestId: grant.clientRequestId }, { receipt })
  const recovered = recover().attempts[0]
  assert.equal(recovered.taskId, receipt.taskId)
  assert.equal(recovered.state, 'unknown')
  assert.ok(recovered.checkout.location)
  const stop = host('host.cancel', 'stop', { dispatchId: 'job0' })
  assert.equal(stop.action.args.taskId, receipt.taskId)
  assert.equal(recover().attempts[0].next, 'verify_stopped')
})

test('W03 · 无法确认检出目录时保留已经核对的宿主停止目标', t => {
  const { dispatch, reply, host, recover } = parallelFixture(t)
  const grant = dispatch(0)
  const receipt = reply(0, false)
  const ticket = host('host.bind', 'attach', { dispatchId: 'job0', clientRequestId: grant.clientRequestId }, { receipt })
  assert.equal(ticket.next, 'verify')
  assert.equal(recover().attempts[0].checkout, null)
  const stop = host('host.cancel', 'stop', { dispatchId: 'job0' })
  assert.equal(stop.action.args.taskId, receipt.taskId)
})

test('W01 · 身份缺失的回执不能固化工作树，越界实改返回冲突文件和责任人', t => {
  const { root, policy, dispatch, reply, host, recover, observe, make, bind } = parallelFixture(t)
  const grant = dispatch(0)
  const receipt = reply(0, false)
  const { worktreePath, ...withoutPath } = receipt
  git(root, 'worktree', 'add', '--detach', worktreePath, policy.parallel.base)
  host('host.bind', 'attach', { dispatchId: 'job0', clientRequestId: grant.clientRequestId }, { receipt: withoutPath })
  const invalid = { ...receipt, taskId: 'unknown' }
  delete invalid.providerInstanceId
  assert.throws(() => host('host.observe', 'unverified', { dispatchId: 'job0' }, { receipt: invalid }),
    { code: 'T3_METADATA_INVALID' })
  assert.equal(recover().attempts[0].checkout, null)
  host('host.observe', 'verified', { dispatchId: 'job0' }, { receipt })
  assert.ok(recover().attempts[0].checkout.location)
  bind(1)
  const second = reply(1, false).worktreePath
  write(second, '公共页.txt', '重叠的实现\n')
  git(second, 'add', '--', '公共页.txt')
  git(second, 'commit', '-m', '超出范围')
  observe(0)
  observe(1)
  policy.results = [make(0), make(1)]
  const result = host('host.integrate', 'check', {})
  assert.equal(result.next, 'resolve')
  assert.equal(result.preview.tree, null)
  assert.ok(result.preview.conflicts.some(c => c.kind === 'scope' && c.path === '公共页.txt' && c.workers.includes('worker1')))
  assert.ok(result.preview.conflicts.some(c => c.kind === 'merge' && c.workers.length === 2))
})

test('W03 · 停止请求与丢失回执均保留权利和原执行入口，不重派', t => {
  const { bind, dispatch, recover, task, msg, host, status } = parallelFixture(t)
  bind(0)
  dispatch(1)
  host('host.lost', 'lost', { dispatchId: 'job1' })
  const stop = host('host.cancel', 'stop', { dispatchId: 'job0' })
  assert.equal(stop.action.args.taskId, 'task0')
  host('host.cancelAck', 'ack', { dispatchId: 'job0', cancelId: 'stop', clientRequestId: stop.clientRequestId },
    { receipt: { taskId: 'task0', status: 'cancel_requested' } })
  const recovery = recover()
  assert.deepEqual(recovery.attempts.map(a => a.next), ['verify_stopped', 'verify_effect'])
  assert.equal(recovery.usage.task.unknown, 1)
  assert.equal(recovery.usage.task.reservations, 2)
  assert.throws(() => task(msg('request.cancel', 'end', { stopped: true, reason: '撤销' })), { code: 'EFFECT_UNKNOWN' })
  assert.throws(() => host('host.integrate', 'preview', {}), { code: 'PARALLEL_BLOCKED' })
  assert.equal(status().mine, true)
  assert.equal(status().state, 'active')
})

test('W04 · 原生执行只有工作者标识时仍计一次，金额阈值以固定精度累计', t => {
  const now = new Date().toISOString()
  const u = summarizeUsage([{ channel: 'native', workerId: 'agent', state: 'succeeded', created: now, updated: now }])
  assert.equal(u.calls, 1)
  const { db, ctx, requestId, bind, observe, host, recover } = parallelFixture(t)
  for (const i of [0, 1]) {
    bind(i)
    observe(i)
    host('host.usage', 'bill' + i, { dispatchId: 'job' + i, meter: {
      taskId: 'task' + i, runId: 'run' + i, source: 'reported', costUsd: i ? 0.1 : 0.7 } })
  }
  assert.equal(recover().usage.task.reported.costUsd, 0.8)
  const alerts = budgetWarnings(db, ctx, requestId, { project: { costUsd: 0.8 } }, 'implement')
  assert.equal(alerts[0].reason, 'threshold')
})

test('W04 · 同一回合只记一次，硬限额禁止派工，实报、估算和缺失分别统计', t => {
  const { policy, ctx, db, msg, dispatch, bind, status, observe, host, recover, reply } = parallelFixture(t)
  policy.maxTokens = 100
  assert.throws(() => dispatch(0), { code: 'TOKENS_UNVERIFIED' })
  delete policy.maxTokens
  assert.equal(status().attempts.length, 0)
  bind(0)
  const grant = bind(1)
  assert.ok(grant.warnings.some(w => w.scope === 'project' && w.key === 'calls'))
  const receipt = reply(0, true)
  const child = { thread: { threadId: receipt.childThreadId, projectId: policy.projectId, parentThreadId: ctx.owner,
    relationshipToParent: 'subagent', archived: false, runCount: 1, status: 'completed', settled: true,
    latestRunId: receipt.childRunId, activeRunId: null, pendingRequestCount: 0,
    model: receipt.model, providerInstanceId: receipt.providerInstanceId, worktreePath: receipt.worktreePath },
    recentRuns: [{ runId: receipt.childRunId, ordinal: 1, status: 'completed', model: receipt.model,
      executedModel: receipt.executedModel, providerInstanceId: receipt.providerInstanceId }] }
  const packet = { message: msg('host.observe', 'finish0', { dispatchId: 'job0' }), receipt, child,
    meter: { taskId: 'task0', runId: 'run0', source: 'reported', tokens: 230, runMs: 200, queueMs: 10 } }
  assert.throws(() => runHost(db, ctx, policy, { ...packet, meter: { ...packet.meter, runId: 'run1' } }), /用量/)
  runHost(db, ctx, policy, packet)
  assert.equal(runHost(db, ctx, policy, packet).reused, true)
  observe(1)
  let usage = recover().usage
  assert.equal(usage.task.calls, 2)
  assert.equal(usage.task.reported.tokens, 230)
  assert.equal(usage.task.missing.tokens, 1)
  assert.equal(usage.task.missing.costUsd, 2)
  assert.equal(usage.project.reported.costUsd, null)
  const input = { dispatchId: 'job1', meter: { taskId: 'task1', runId: 'run1', source: 'estimated', costUsd: 0.25, tokens: 120 } }
  host('host.usage', 'supplement', input)
  assert.throws(() => host('host.usage', 'duplicate', input), { code: 'METER_EXISTS' })
  usage = recover().usage
  assert.equal(usage.roles[0].estimated.costUsd, 0.25)
  assert.equal(usage.project.reported.tokens, 230)
  assert.equal(usage.task.missing.costUsd, 1)
  assert.deepEqual(usage.executions.map(a => a.model), ['guide-1', 'guide-1'])
})

function approvedFixture(t) {
  const f = parallelFixture(t)
  const { root, bind, observe, policy, make, host, msg, db, ctx } = f
  git(root, 'config', 'user.name', 'Test integrator')
  git(root, 'config', 'user.email', 'fixture@example.org')
  bind(0)
  bind(1)
  observe(1)
  observe(0)
  policy.results = [make(0), make(1)]
  const { target, preview, revision } = host('host.integrate', 'preview', {})
  assert.equal(preview.ready, true)
  assert.equal(target.ref, 'refs/heads/main')
  const { base, tree } = preview
  policy.merge = { approved: true, stopped: true, operationId: 'promote', revision, previewId: 'preview',
    branch: target.ref, base, tree }
  const envelope = { message: msg('host.merge', 'promote', { previewId: 'preview', tree }) }
  const merge = () => mergeWithHost(db, ctx, policy, envelope)
  return { ...f, preview, envelope, merge }
}

test('G01 · 一次授权整合预览版本，主目录生成单一提交，重放不写入，仍需重新验证', async t => {
  const { root, policy, preview, merge, status, check, recover, task, msg, evidence, board } = approvedFixture(t)
  assert.equal(board().integration, 'ready')
  const pending = merge()
  assert.equal(status().pendingMerge.mergeId, 'promote')
  assert.equal(board().integration, 'pending')
  assert.equal((await merge()).reused, true)
  assert.throws(() => task(msg('request.cancel', 'cancel', { reason: '撤回', stopped: true })), { code: 'MERGE_PENDING' })
  const result = await pending
  assert.equal(result.next, 'retest')
  assert.equal(status().pendingMerge, null)
  assert.equal(board().integration, 'retest')
  assert.equal(recover().integration.data.mergeId, 'promote')
  assert.equal(git(root, 'rev-parse', 'HEAD'), result.merge.commit)
  assert.equal(git(root, 'rev-parse', 'HEAD^'), preview.base)
  assert.equal(git(root, 'rev-parse', 'HEAD^{tree}'), preview.tree)
  assert.equal(git(root, 'status', '--porcelain'), '')
  assert.equal(check().ready, false)
  assert.equal((await merge()).reused, true)
  for (const item of policy.results) assert.equal(gitBaseline(item.worktree), item.commit)
  const { attempt } = task(msg('attempt.reserve', 'check', { attempt: 1, role: 'other', step: 'test',
    channel: 'local', artifact: result.artifact }))
  assert.equal(fs.readFileSync(path.join(root, '公共页.txt'), 'utf8'), '新版 0\n')
  assert.equal(fs.readFileSync(path.join(root, 'src/旧文件'), 'utf8'), '新版 1\n')
  task(msg('attempt.record', 'pass', { attemptId: attempt.id, state: 'succeeded', workerId: 'qa' }))
  evidence('new-proof', 0, { attemptId: attempt.id })
  assert.equal(check().ready, true)
  assert.equal(board().integration, 'verified')
  assert.doesNotMatch(JSON.stringify(board()), /refs\/heads|worker0|fixture-lead|worktree|reviewId|headCommit/)
  git(root, 'commit', '--allow-empty', '-m', '同树的不同提交')
  assert.equal(board().integration, 'changed')
  assert.equal(check().ready, false)
})

test('G02 · 授权缺失、写入未停止、换分支或现场变动时不改用户文件、索引和分支', async t => {
  const { root, policy, merge, status, preview, board } = approvedFixture(t)
  const original = policy.merge
  for (const change of [{ approved: false }, { stopped: false }, { previewId: 'other' },
    { operationId: 'old' }, { branch: 'refs/heads/other' }, { revision: 1 }, { base: preview.tree }, { tree: preview.base }]) {
    policy.merge = { ...original, ...change }
    await assert.rejects(merge(), { code: 'PARALLEL_BLOCKED' })
  }
  policy.merge = original
  git(root, 'switch', '-c', 'other')
  assert.equal(board().integration, 'changed')
  await assert.rejects(merge(), { code: 'PARALLEL_BLOCKED' })
  git(root, 'switch', 'main')
  write(policy.results[0].worktree, '保留成果', '待核实的未提交内容')
  await assert.rejects(merge(), { code: 'PARALLEL_BLOCKED' })
  fs.unlinkSync(path.join(policy.results[0].worktree, '保留成果'))
  write(root, '公共页.txt', '用户暂存内容')
  git(root, 'add', '--', '公共页.txt')
  write(root, '公共页.txt', '用户未提交内容')
  const before = state(root)
  await assert.rejects(merge(), { code: 'PARALLEL_BLOCKED' })
  assert.deepEqual(state(root), before)
  assert.equal(fs.readFileSync(path.join(root, '公共页.txt'), 'utf8'), '用户未提交内容')
  assert.equal(status().pendingMerge, null)
})

test('G03 · 授权入库与实际落地之间出现用户文件，保留授权消耗记录，不重放、不提前释放', async t => {
  const { root, host, merge, status, preview, task, msg, board } = approvedFixture(t)
  const pending = merge()
  write(root, '现场草稿', '请保留')
  await assert.rejects(pending, { code: 'MERGE_PENDING' })
  const { mergeId } = status().pendingMerge
  assert.equal(board().integration, 'pending')
  assert.equal(gitBaseline(root), preview.base)
  assert.equal(fs.readFileSync(path.join(root, '现场草稿'), 'utf8'), '请保留')
  assert.throws(() => host('host.accept', 'fake', { previewId: 'preview', tree: preview.tree, mergeId }))
  assert.throws(() => host('host.integrate', 'other', {}), { code: 'MERGE_PENDING' })
  assert.throws(() => task(msg('request.cancel', 'cancel', { reason: '撤销', stopped: true })), { code: 'MERGE_PENDING' })
  const abort = () => host('host.abortMerge', 'abort', { mergeId, stopped: true, checked: '确认没有写入者，原基线完整' })
  assert.throws(abort)
  fs.unlinkSync(path.join(root, '现场草稿'))
  assert.equal(abort().next, 'preview')
  assert.equal(status().pendingMerge, null)
  assert.equal((await merge()).reused, true)
  assert.equal(gitBaseline(root), preview.base)
})

test('G04 · Git 已写入但回执中断，仅精确目标可补记，旧证据不复用', async t => {
  const { db, ctx, root, policy, envelope, host, merge, preview, status, recover, check } = approvedFixture(t)
  const ticket = runHost(db, ctx, policy, envelope)
  const { commit } = ticket.merge
  assert.equal(recover().pendingMerge.commit, commit)
  assert.equal(gitBaseline(root), preview.base)
  assert.equal((await merge()).reused, true)
  git(root, 'merge', '--ff-only', commit)
  const accept = () => host('host.accept', 'recover-accept', { mergeId: 'promote', previewId: 'preview', tree: preview.tree })
  git(root, 'switch', '-c', 'look-alike')
  assert.throws(accept)
  git(root, 'switch', 'main')
  assert.equal(accept().next, 'retest')
  assert.equal(status().pendingMerge, null)
  assert.equal(check().ready, false)
  assert.equal(gitBaseline(root), commit)
})

function t3Fixture(t) {
  const f = parallelFixture(t)
  const { policy, root, dirs, sample, status, msg, db, ctx, reply } = f
  const envelope = { snapshot: sample.snapshot, destination: { ...sample.destination,
    worktree: { isolated: true, base: policy.parallel.base, read: 'project', enforced: true, writes: ['公共页.txt'] } },
    message: msg('host.dispatch', 'send', { step: 'step0', role: 'implement', artifact: status().artifact,
      attempt: 1, brief: '只处理公共页' }) }
  const counts = { sent: 0, reads: 0, stopped: 0, status: 0 }
  const live = { ...reply(0, false), worktreePath: 'C:\\fake', summary: 'PRIVATE' }
  let phase = 'running'
  const tools = {
    t3_worktree_status: () => ({ attached: false, projectWorkspaceRoot: root, branch: 'main', worktreePath: null }),
    t3_worktree_list: () => ({ structuredContent: { isRepo: true, isAtRepositoryRoot: true,
      refs: [{ current: true, name: 'main', worktreePath: root }] } }),
    verifyWorktreeScope: ({ base, writes, read }) => ({ base, writes, read, isolated: true, enforced: true }),
    delegate_task(args) {
      assert.equal(args.isolation, 'worktree')
      counts.sent++
      git(root, 'worktree', 'add', '--detach', dirs[0], policy.parallel.base)
      return { structuredContent: live }
    },
    t3_thread_read({ threadId }) {
      counts.reads++
      assert.equal(threadId, live.childThreadId)
      const done = phase !== 'running'
      return { thread: { threadId, projectId: policy.projectId, parentThreadId: policy.controllerId,
        relationshipToParent: 'subagent', archived: false, runCount: 1, status: phase, settled: done,
        latestRunId: live.childRunId, activeRunId: done ? null : live.childRunId, pendingRequestCount: 0,
        model: live.model, providerInstanceId: live.providerInstanceId, worktreePath: dirs[0] },
      recentRuns: [{ runId: live.childRunId, ordinal: 1, status: phase, model: live.model,
        executedModel: phase === 'completed' ? live.model : null, providerInstanceId: live.providerInstanceId }] }
    },
    task_status({ taskId }) {
      counts.status++
      assert.equal(taskId, live.taskId)
      assert.notEqual(phase, 'running')
      return { ...live, status: phase, workState: 'result_available', latestTerminalRunId: live.childRunId,
        latestTerminalStatus: phase, executedModel: phase === 'completed' ? live.model : null, headCommit: '0'.repeat(40) }
    },
    task_cancel({ taskId }) {
      counts.stopped++
      return { taskId, status: 'cancel_requested' }
    },
  }
  const send = (overrides = {}) => executeWithHost(db, ctx, policy, envelope, { ...tools, ...overrides })
  const notice = data => observeWithHost(db, ctx, policy, data, tools)
  return { ...f, counts, live, tools, send, notice, envelope, finish: state => { phase = state } }
}

test('T01 · 真实工具形状：多仓父窗口或无强制范围仅预览，执行后按通知核对线程与 Git，重复通知不轮询', async t => {
  const { send, status, msg, notice, counts, live, make, finish, recover, db } = t3Fixture(t)
  for (const overrides of [{ verifyWorktreeScope: undefined },
    { t3_worktree_list: () => ({ refs: [], isRepo: false, hasPrimaryRemote: false }) },
    { verifyWorktreeScope: () => ({ enforced: true, writes: ['elsewhere'] }) }]) {
    const result = await send(overrides)
    assert.equal(result.next, 'plan')
    assert.equal(status().attempts.length, 0)
    assert.equal(counts.sent, 0)
  }
  const initial = await send()
  assert.equal(initial.receipt.attemptState, 'running')
  assert.ok(recover().attempts[0].checkout.location)
  assert.equal(counts.status, 0)
  const completed = { message: msg('host.observe', 'done', { dispatchId: 'send' }), completionTaskId: live.taskId }
  await assert.rejects(notice({ ...completed, completionTaskId: 'other' }), { code: 'RECEIPT_MISMATCH' })
  assert.equal(counts.status, 0)
  const actual = make(0)
  finish('completed')
  assert.equal((await notice(completed)).attemptState, 'succeeded')
  assert.equal((await notice(completed)).reused, true)
  assert.equal(recover().attempts[0].checkout.commit, actual.commit)
  assert.deepEqual(counts, { sent: 1, reads: 2, status: 1, stopped: 0 })
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT receipt FROM bot_operations').all()), /PRIVATE|fake/)
})

test('T02 · 失联按原调用号恢复，停止走已绑定任务，取消简报不代替终态', async t => {
  const { db, ctx, policy, send, msg, counts, notice, live, tools, finish, board, status } = t3Fixture(t)
  const missed = await send({ delegate_task: args => { tools.delegate_task(args); throw Error('lost') } })
  assert.equal(missed.receipt.attemptState, 'unknown')
  const bind = clientRequestId => notice({ message: msg('host.bind', 'late', { dispatchId: 'send', clientRequestId }), receipt: live })
  await assert.rejects(bind('wrong'), { code: 'BINDING_MISMATCH' })
  assert.equal(counts.reads, 0)
  await bind(missed.operation.clientRequestId)
  const stop = { message: msg('host.cancel', 'stop', { dispatchId: 'send' }) }
  await executeWithHost(db, ctx, policy, stop, tools)
  assert.equal(board().attempts[0].stopPending, true)
  assert.equal((await executeWithHost(db, ctx, policy, stop, tools)).invoked, false)
  assert.equal(counts.stopped, 1)
  finish('cancelled')
  await notice({ message: msg('host.observe', 'end', { dispatchId: 'send' }), completionTaskId: live.taskId })
  assert.equal(status().attempts[0].state, 'stopped')
  assert.equal(board().attempts[0].stopPending, undefined)
})

test('T03 · stdin 或复制过的证明均不能冒领写权限，缺少子线程证据不能结算', async t => {
  const { root, ctx, policy, envelope, db, status, send, tools, live, msg } = t3Fixture(t)
  assert.equal(runHost(db, ctx, policy, envelope).next, 'plan')
  const current = tools.t3_worktree_status()
  const list = tools.t3_worktree_list().structuredContent
  const proof = attestWorkspace(ctx, policy, envelope.message, current, list, verifyCheckout(ctx, current, list),
    envelope.destination.worktree)
  assert.ok(proof)
  assert.equal(runHost(db, ctx, policy, structuredClone({ ...envelope,
    destination: { ...envelope.destination, worktree: proof } })).next, 'plan')
  assert.equal(status().attempts.length, 0)
  await send()
  const fake = { ...live, worktreePath: root, status: 'cancelled', workState: 'result_available',
    latestTerminalStatus: 'cancelled', latestTerminalRunId: live.childRunId }
  assert.throws(() => runHost(db, ctx, policy, {
    message: msg('host.observe', 'cancelled', { dispatchId: 'send' }), receipt: fake,
  }), { code: 'T3_METADATA_INVALID' })
  assert.equal(status().attempts[0].state, 'running')
})

test('T04 · 首次回执与子线程待办矛盾时不降级为已停止', async t => {
  const { send, tools, live, status, finish } = t3Fixture(t)
  finish('cancelled')
  const result = await send({
    delegate_task(args) {
      tools.delegate_task(args)
      return { ...live, status: 'cancelled', workState: 'result_available',
        latestTerminalStatus: 'cancelled', latestTerminalRunId: live.childRunId }
    },
    t3_thread_read(args) {
      const child = tools.t3_thread_read(args)
      child.thread.pendingBackgroundTasks = [{}]
      return child
    },
  })
  assert.equal(result.issue, 'CHECKOUT_UNCONFIRMED')
  assert.equal(status().attempts[0].state, 'unknown')
})

test('G05 · 整合中断后仅经确认和停写检查的接管者可对账，不能重发整合', async t => {
  const { db, ctx, root, policy, envelope, status, msg, preview, merge } = approvedFixture(t)
  const ticket = runHost(db, ctx, policy, envelope)
  const next = { ...ctx, owner: 'replacement', previousOwner: ctx.owner, previousState: 'inactive' }
  const takeover = (extra = {}) => runTask(db, next, msg('request.takeover', 'transfer',
    { mergeId: 'promote', stopped: true, checked: '原主控和写入进程均已停止', ...extra }))
  assert.throws(() => takeover(), { code: 'MERGE_PENDING' })
  assert.throws(() => takeover({ confirmedByUser: true, mergeId: 'other' }), { code: 'MERGE_PENDING' })
  const lock = path.join(root, '.git', 'index.lock')
  write(root, '.git/index.lock', 'busy')
  assert.throws(() => takeover({ confirmedByUser: true }), { code: 'MERGE_UNSAFE' })
  fs.unlinkSync(lock)
  git(root, 'merge', '--ff-only', ticket.merge.commit)
  takeover({ confirmedByUser: true })
  assert.equal(status().mine, false)
  await assert.rejects(merge(), { code: 'NOT_OWNER' })
  const grant = { ...policy, controllerId: next.owner, threadId: next.owner }
  const host = (op, input) => runHost(db, next, grant, { message: msg(op, op, input) })
  assert.throws(() => host('host.integrate', {}), { code: 'MERGE_PENDING' })
  assert.throws(() => runTask(db, next, msg('request.cancel', 'cancel', { reason: '结束', stopped: true })),
    { code: 'MERGE_PENDING' })
  const result = host('host.accept', { mergeId: 'promote', previewId: 'preview', tree: preview.tree })
  assert.equal(result.next, 'retest')
  assert.equal(recoverHost(db, next, policy.requestId).pendingMerge, null)
})

test('G06 · 在移动引用或写入索引之前核实目标单文件容量', async t => {
  const { root, policy, bind, make, observe, db, ctx, msg, status, host } = parallelFixture(t)
  git(root, 'config', 'user.name', 'Integration')
  git(root, 'config', 'user.email', 'test@example.org')
  bind(0)
  bind(1)
  const file = make(0)
  fs.writeFileSync(path.join(file.worktree, '公共页.txt'), Buffer.alloc(16 * 1024 * 1024 + 1, 97))
  git(file.worktree, 'add', '公共页.txt')
  git(file.worktree, 'commit', '-m', 'large')
  observe(0)
  observe(1)
  policy.results = [make(0), make(1)]
  const { target, preview, revision } = host('host.integrate', 'preview', {})
  policy.merge = { approved: true, stopped: true, branch: target.ref, base: preview.base, tree: preview.tree,
    revision, previewId: 'preview', operationId: 'large' }
  const before = state(root)
  await assert.rejects(mergeWithHost(db, ctx, policy, {
    message: msg('host.merge', 'large', { previewId: 'preview', tree: preview.tree }),
  }), { code: 'ARTIFACT_TOO_LARGE' })
  assert.equal(status().pendingMerge, null)
  assert.deepEqual(state(root), before)
})

test('G07 · 目标检出字节与未改动的成果文件合计超限也要在写回前拒绝', t => {
  const { root, base, job } = fixture(t)
  const tip = job('大任务', { '公共页.txt': '增加几行文字\n' })
  const before = state(root)
  assert.throws(() => prepareCommit(root, {
    base, tree: git(root, 'rev-parse', tip.commit + '^{tree}'), files: ['公共页.txt'],
    unchangedBytes: 64 * 1024 * 1024 - 1, target: mergeTarget(root),
  }), { code: 'ARTIFACT_TOO_LARGE' })
  assert.deepEqual(state(root), before)
})

test('G08 · 分离 HEAD 不产生可验收预览，切回分支也不能使用原预览号', t => {
  const { root, host, policy, bind, observe, make } = parallelFixture(t)
  bind(0)
  bind(1)
  observe(0)
  observe(1)
  policy.results = [make(0), make(1)]
  git(root, 'switch', '--detach')
  const { preview } = host('host.integrate', 'detached', {})
  assert.equal(preview.ready, false)
  assert.equal(preview.conflicts[0].kind, 'detached')
  git(root, 'switch', 'main')
  assert.throws(() => host('host.accept', 'bad', { previewId: 'detached', tree: preview.tree }), { code: 'PARALLEL_BLOCKED' })
})

test('T05 · 取消或失败终态仍需核对原工作树物理身份', async t => {
  const { root, send, tools, finish, live, msg, notice, status } = t3Fixture(t)
  await send()
  const original = tools.t3_thread_read
  tools.t3_thread_read = args => {
    const child = original(args)
    child.thread.worktreePath = root
    return child
  }
  for (const state of ['cancelled', 'failed']) {
    finish(state)
    await assert.rejects(notice({ message: msg('host.observe', state, { dispatchId: 'send' }), completionTaskId: live.taskId }))
    assert.equal(status().attempts[0].state, 'running')
  }
  tools.t3_thread_read = original
  finish('cancelled')
  assert.equal((await notice({ message: msg('host.observe', 'original', { dispatchId: 'send' }),
    completionTaskId: live.taskId })).attemptState, 'stopped')
})
