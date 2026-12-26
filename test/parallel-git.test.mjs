import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { budgetWarnings, summarizeUsage } from '../src/usage.mjs'
import { identify } from '../src/projects.mjs'
import { openStore, write as writeDb } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { previewParallel, recoverHost, runHost } from '../src/host.mjs'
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
  const host = (op, id, input, rest) => runHost(db, ctx, policy, { message: msg(op, id, input), ...rest })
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
  return { root, db, ctx, requestId, make, policy, dispatch, bind, status, observe, check, evidence, host, msg, reply,
    recover: () => recoverHost(db, ctx, requestId), task }
}

test('W02 · 独立任务预检、手工合并、再验收，旧证据和失败重测都不能提前交付', t => {
  const { root, db, ctx, requestId, recover, make, policy, dispatch, bind, status, observe, check, evidence, host, task, msg } = parallelFixture(t)
  assert.equal(previewParallel(db, ctx, policy, requestId).mayDispatch, false)
  assert.throws(() => dispatch(0, false), { code: 'PARALLEL_BLOCKED' })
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
  host('host.observe', 'unverified', { dispatchId: 'job0' }, { receipt: invalid })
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
  const packet = { message: msg('host.observe', 'finish0', { dispatchId: 'job0' }), receipt: reply(0, true),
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
