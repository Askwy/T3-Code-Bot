import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
// No real Git, T3, browser, panel, or model. The sole expected process lookup
// is workspace() checking whether a plain fixture folder is a Git repository.
const guard = `
  import cp from 'node:child_process'
  import os from 'node:os'
  import { registerHooks, syncBuiltinESMExports } from 'node:module'
  const deny = () => process.exit(96)
  os.userInfo = () => ({ username: process.env.TEST_VIEWER, uid: 123, homedir: process.env.HOME })
  cp.spawnSync = (file, args) => file === 'git' && args.includes('rev-parse') ? { status: 1 } : deny()
  cp.spawn = cp.execFile = cp.exec = cp.fork = deny
  syncBuiltinESMExports()
  globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny
  registerHooks({ resolve(name, ctx, next) {
    if (/^(?:node:)?(?:net|tls|dns|dgram|https?|http2)(?:\\/|$)/.test(name)) deny()
    return next(name, ctx)
  } })
`
const marker = '</script><i id="outside-snapshot">意外元素</i><script>'

function workspace(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'bot-panel-cli-'))
  const created = lstatSync(dir, { bigint: true })
  t.after(() => {
    const actual = lstatSync(dir, { bigint: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), base)
    assert.ok(path.basename(dir).startsWith('bot-panel-cli-'))
    assert.ok(actual.isDirectory() && !actual.isSymbolicLink())
    assert.equal(actual.dev, created.dev)
    assert.equal(actual.ino, created.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const home = path.join(dir, '独立任务库')
  const env = {
    HOME: dir, USERPROFILE: dir, PATH: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
    T3CODE_HOME: path.join(dir, 't3'), DYNAMIC_DEV_HOME: path.join(dir, 'default-home'),
    DYNAMIC_DEV_CODEX_DIR: path.join(dir, 'codex'),
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function call(args, { error, message, cwd = dir, viewer = 'first' } = {}) {
    const flags = ['--permission', '--allow-fs-read=*', '--disable-warning=ExperimentalWarning',
      '--import', 'data:text/javascript,' + encodeURIComponent(guard)]
    if (args[0] === 'task') flags.push('--allow-fs-write=' + dir)
    else {
      assert.ok(args.includes('--json') || args.includes('--snapshot'))
      if (args.includes('--snapshot')) flags.push('--allow-fs-write=' + args[args.indexOf('--snapshot') + 1])
    }
    const r = spawnSync(process.execPath, [...flags, cli, 'bot', ...args], {
      cwd, env: { ...env, TEST_VIEWER: viewer }, windowsHide: true, timeout: 15000, encoding: 'utf8',
      input: JSON.stringify(message),
    })
    assert.ifError(r.error)
    assert.equal(r.signal, null)
    assert.notEqual(r.status, 96, '面板导出不得启动外部程序或网络')
    assert.equal(r.status, error ? 2 : 0, r.stderr || r.stdout)
    if (error) {
      assert.equal(r.stdout, '')
      assert.equal(JSON.parse(r.stderr).error, error, r.stderr)
      assert.ok(!r.stderr.includes(path.basename(dir)))
      return
    }
    assert.equal(r.stderr, '')
    return args.includes('--snapshot') ? r.stdout : JSON.parse(r.stdout)
  }
  const panel = (args, opts) => call(['panel', ...args], opts)
  const start = (name, goal) => {
    const root = path.join(dir, name)
    mkdirSync(root)
    writeFileSync(path.join(root, '成果.txt'), 'PRIVATE-CONTENT')
    const task = message => call(['task', '-', '--home', home, '--root', root, '--actor', 'PRIVATE-OWNER'], { message })
    const job = task({ v: 1, op: 'request.start', operationId: 'start', input: {
      goal, paths: ['成果.txt'], criteria: ['检查内容'],
    } })
    assert.equal(job.state, 'active')
    return { root, job, task }
  }
  return { call, panel, start, home, dir, env }
}

function readSnapshot(file) {
  const html = readFileSync(file, 'utf8')
  assert.doesNotMatch(html, /<!--INITIAL-->|<i id="outside-snapshot">/)
  const tag = /<script\b[^>]*\bid="initial"[^>]*>(.*?)<\/script>/su.exec(html)
  assert.ok(tag, '未找到快照中承载数据的标签')
  assert.ok(!tag[1].includes('<'), '数据不得提前结束 JSON 标签')
  const { data, live } = JSON.parse(tag[1])
  assert.ok(!live)
  return { html, data }
}

function onlyProject(data) {
  assert.equal(data.projects.length, 1)
  assert.equal(data.projects[0].id, data.selected)
  assert.equal(Object.hasOwn(data.projects[0], 'path'), false)
  assert.equal(Object.hasOwn(data, 'links'), false)
}

test('离线演示导出 JSON 与交互快照，已存在目标保持原样', t => {
  const { panel, dir, home, env } = workspace(t)
  const file = path.join(dir, '离线示例.html')
  const sample = panel(['demo', '--json'])
  panel(['demo', '--snapshot', file])
  const { html, data } = readSnapshot(file)
  for (const result of [sample, data]) {
    onlyProject(result)
    assert.equal(result.pilot, true)
    const done = result.tasks.find(item => item.state === 'completed')
    const active = result.tasks.find(item => item.state === 'active')
    assert.equal(done.bot.holdsWrite, false)
    assert.equal(active.bot.holdsWrite, true)
    const attempt = active.bot.attempts.find(item => item.state === 'unknown')
    assert.equal(attempt.verification, 'unverified')
    assert.equal(attempt.actual, null)
    assert.equal(attempt.live.state, 'unavailable')
    assert.ok(Number.isFinite(Date.parse(attempt.live.checkedAt)))
    assert.equal(attempt.cost.kind, 'unknown')
    assert.doesNotMatch(JSON.stringify(result), /fixture-lead|fixture-project|thread:delegated-task:/)
  }
  panel(['demo', '--snapshot', file], { error: 'EEXIST' })
  assert.equal(readFileSync(file, 'utf8'), html)
  panel(['demo', '--json', '--home', home], { error: 'INVALID_ARGUMENT' })
  panel(['demo', '--snapshot', file + '.txt'], { error: 'INVALID_ARGUMENT' })
  for (const path of [home, env.DYNAMIC_DEV_HOME, env.T3CODE_HOME]) assert.equal(existsSync(path), false)
})

test('同库两个工程按实际根隔离，JSON 和 HTML 不携带兄弟项目、原路径或可注入元素', t => {
  const { panel, dir, home, call, start } = workspace(t)
  assert.equal(call(['task', 'init', '--home', home]).schema, 4)
  const goal = '边界输入 $& ' + marker
  const a = start('甲工程', goal)
  const b = start('甲工程-PRIVATE-SIBLING', 'PRIVATE-OTHER-GOAL')
  a.task({ v: 1, op: 'request.checkpoint', requestId: a.job.requestId,
    operationId: 'checkpoint', expectedRevision: a.job.revision,
    input: { done: ['阶段完成'], locations: [path.join(a.root, '成果.txt'), '成果.txt'], pending: [], next: '复核' },
  })
  const database = path.join(home, 'state.sqlite')
  const before = readFileSync(database)
  const selected = ['--home', home, '--root', a.root]
  const json = panel([...selected, '--json'], { cwd: b.root })
  const file = path.join(dir, '仅甲.html')
  panel([...selected, '--snapshot', file], { cwd: b.root })
  const { html, data } = readSnapshot(file)
  for (const result of [json, data]) {
    onlyProject(result)
    assert.equal(result.pilot, false)
    assert.equal(result.tasks.length, 1)
    assert.equal(result.tasks[0].id, a.job.requestId)
    assert.equal(result.tasks[0].goal, goal)
    assert.equal(result.tasks[0].bot.holdsWrite, true)
    assert.ok(result.tasks[0].progress.locations.includes('成果.txt'))
  }
  for (const document of [JSON.stringify(json), html]) {
    assert.doesNotMatch(document, /PRIVATE-SIBLING|PRIVATE-OTHER-GOAL|PRIVATE-OWNER|PRIVATE-CONTENT/)
    assert.ok(!document.includes(b.job.requestId))
    assert.ok(!document.includes(path.basename(dir)))
  }
  const second = panel(['--home', home, '--json'], { cwd: b.root })
  onlyProject(second)
  assert.deepEqual(second.tasks.map(item => item.id), [b.job.requestId])
  assert.notEqual(second.selected, json.selected)
  assert.ok(!JSON.stringify(second).includes(a.job.requestId))
  panel([...selected, '--snapshot', file], { error: 'EEXIST' })
  assert.equal(readFileSync(file, 'utf8'), html)
  assert.deepEqual(readFileSync(database), before)
})

test('缺少唯一项目匹配时拒绝导出，不能退回同库最近任务', t => {
  const { panel, dir, home, call, start } = workspace(t)
  call(['task', 'init', '--home', home])
  start('甲', '未选中的甲')
  start('乙', '未选中的乙')
  const file = path.join(dir, '错误输出.html')
  const before = readFileSync(path.join(home, 'state.sqlite'))
  for (const opts of [[], ['--root', dir]]) {
    panel(['--home', home, ...opts, '--json'], { error: 'PROJECT_UNAVAILABLE' })
    panel(['--home', home, ...opts, '--snapshot', file], { error: 'PROJECT_UNAVAILABLE' })
    assert.equal(existsSync(file), false)
  }
  assert.deepEqual(readFileSync(path.join(home, 'state.sqlite')), before)
})

test('成员代号误填绝对路径时，导出保留不同接手人及对应关系，隐藏原始代号', t => {
  const { panel, dir, home, call, start } = workspace(t)
  call(['task', 'init', '--home', home])
  const { task, job, root } = start('演练', '核对交接信息')
  const ids = ['C:\\PRIVATE-AGENT\\one', 'C:\\PRIVATE-AGENT\\two']
  task({
    v: 1, op: 'request.report', operationId: 'report', requestId: job.requestId, expectedRevision: job.revision,
    input: {
      stage: '待复核',
      agents: ids.map((id, i) => ({ id, role: '审查', name: ['甲', '乙'][i], state: 'active', work: '核对' })),
      handoff: { to: ids.toReversed(), task: '复核完成后交回' },
    },
  })
  const args = ['--home', home, '--root', root]
  const json = panel([...args, '--json'])
  const file = path.join(dir, '交接.html')
  panel([...args, '--snapshot', file])
  const { html, data } = readSnapshot(file)
  for (const result of [json, data]) {
    const entry = result.tasks[0]
    const recipients = ['乙', '甲'].map(name => entry.agents.find(a => a.name === name)?.id)
    assert.ok(recipients.every(id => typeof id === 'string' && id && id !== 'main'))
    assert.equal(new Set(recipients).size, 2)
    assert.deepEqual(entry.next.to, recipients)
    assert.ok(!JSON.stringify(result).includes('PRIVATE-AGENT'), '成员代号或接手列表中仍有绝对路径')
  }
  assert.ok(!html.includes('PRIVATE-AGENT'))
})

test('同一工程中的不同本机用户仍只能导出自己绑定的任务', t => {
  const { panel, dir, home, call, start } = workspace(t)
  call(['task', 'init', '--home', home])
  const { root, job } = start('共享工程', '第一位使用者的任务')
  const args = ['--home', home, '--root', root]
  const second = call(['task', '-', ...args, '--actor', 'fixture-second'], { viewer: 'second', message: {
    v: 1, op: 'request.start', operationId: 'second',
    input: { goal: '第二位使用者的任务', paths: ['成果.txt'], criteria: ['核对'] },
  } })
  assert.equal(second.state, 'queued')
  for (const [viewer, expected, other] of [['first', job, second], ['second', second, job]]) {
    const json = panel([...args, '--json'], { viewer })
    const file = path.join(dir, viewer + '.html')
    panel([...args, '--snapshot', file], { viewer })
    const { data, html } = readSnapshot(file)
    for (const result of [json, data]) {
      assert.deepEqual(result.tasks.map(item => item.id), [expected.requestId])
      assert.ok(!JSON.stringify(result).includes(other.requestId))
    }
    assert.ok(!html.includes(other.requestId))
    assert.equal(json.projects[0].open, 1)
  }
})
