import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { board, createPanelReader } from '../src/board.mjs'
import { boardTasks } from '../src/board-view.mjs'
import { pendingSwitch } from '../src/host-state.mjs'
import { changeBlock, identify } from '../src/projects.mjs'
import { start, status } from '../src/queue.mjs'
import { openStore, write } from '../src/store.mjs'
import { installTaskSchema } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'
import { pathKey } from '../src/workspace.mjs'

function fixture(t) {
  const temp = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(temp, 'bot-panel-poll-'))
  const initial = lstatSync(base, { bigint: true })
  const home = path.join(base, 'data')
  const root = path.join(base, 'project')
  mkdirSync(root)
  writeFileSync(path.join(root, 'work.txt'), 'one')
  const db = openStore(home)
  let reader
  t.after(() => {
    reader?.close()
    db.close()
    const current = lstatSync(base, { bigint: true })
    assert.equal(path.dirname(realpathSync.native(base)), temp)
    assert.equal(realpathSync.native(base), base)
    assert.ok(current.isDirectory() && !current.isSymbolicLink() &&
      current.dev === initial.dev && current.ino === initial.ino)
    rmSync(base, { recursive: true, maxRetries: 3 })
  })
  write(db, () => {
    installTaskSchema(db)
    db.exec('PRAGMA user_version=4')
  })
  const { tag: project } = identify(db, { root, identity: '["test-env","test-project"]', repository: null })
  const context = { root, project, owner: 'sample-owner', userId: 'sample-user' }
  const query = { root, selected: project, viewerId: context.userId }
  let serial = 0
  const create = (goal, fields = {}) => runTask(db, { ...context, ...fields }, {
    v: 1, op: 'request.start', operationId: 'start-' + ++serial,
    input: { goal, paths: ['work.txt'], criteria: ['检查记录'] },
  })
  reader = new DatabaseSync(path.join(home, 'state.sqlite'), { readOnly: true })
  function panel(live = {}) {
    const feed = createPanelReader(reader, { readThread: () => null, ...live })
    t.after(() => feed.close())
    let sequence = 0
    return (options = query, host = false) => {
      const frame = JSON.parse(feed.render(options, ++sequence, host))
      assert.equal(frame.sequence, sequence)
      assert.ok(Number.isFinite(Date.parse(frame.time)))
      return frame.data
    }
  }
  return { db, reader, home, root, context, query, create, panel }
}

test('隔离的面板输入流保持原有帧格式，不能通过消息切换绑定或启用宿主', t => {
  const { db, root, home, query, create } = fixture(t)
  create('可见目标')
  create('其他用户内容', { userId: 'other' })
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const script = fileURLToPath(new URL('../src/panel-feed.mjs', import.meta.url))
  const input = [{ sequence: 12 }, { sequence: 13, viewerId: 'other', root: 'foreign', selected: 'other' },
    { sequence: 'invalid' }, {}].map(o => JSON.stringify(o)).join('\n') + '\n'
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script], {
    cwd: root, encoding: 'utf8', input, windowsHide: true, timeout: 10000,
    env: { ...process.env, DYNAMIC_DEV_ROOT: root, DYNAMIC_DEV_HOME: home,
      DYNAMIC_DEV_PANEL_USER: query.viewerId, DYNAMIC_DEV_PANEL_TAG: query.selected,
      DYNAMIC_DEV_PANEL_HOST: '0', T3CODE_CLI_PATH: path.join(root, 'disabled') },
  })
  assert.equal(child.status, 0, child.stderr)
  const rows = child.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, 4)
  assert.deepEqual(rows.map(row => row.sequence), [12, 13, undefined, undefined])
  assert.deepEqual(rows[0].data, rows[1].data)
  assert.deepEqual(rows[0].data, rows[3].data)
  assert.deepEqual(rows[0].data.tasks.map(row => row.goal), ['可见目标'])
  assert.deepEqual(rows[2], { error: '无法读取本机进度，正在重试。' })
  assert.doesNotMatch(child.stdout, /其他用户内容|sample-owner|sample-user|"live"/)
})

test('轮询复用只限未变的用户与目录，库外入口变化、无修订号提交和项目排除立即可见', t => {
  const { db, reader, root, query, create, panel } = fixture(t)
  const { requestId } = create('我的任务')
  create('另一用户', { userId: 'other' })
  const second = path.join(root, 'checkout')
  mkdirSync(second)
  db.prepare('INSERT INTO locations(project,folder) VALUES (?,?)').run(query.selected, pathKey(second))
  create('另一目录', { root: second })
  const poll = panel()
  const first = poll()
  assert.deepEqual(first.tasks.map(r => r.goal), ['我的任务'])
  assert.deepEqual(poll(), first)
  writeFileSync(path.join(root, 'AGENTS.md'), changeBlock('', true))
  assert.equal(poll().entrySource, 'local')
  db.prepare('UPDATE activity SET label=? WHERE request=?').run('刚刚更新', requestId)
  assert.equal(poll().tasks[0].timeline[0].label, '刚刚更新')
  for (const params of [{ ...query, viewerId: 'other' }, { ...query, root: second }, query]) {
    assert.deepEqual(poll(params), JSON.parse(JSON.stringify(board(reader, params).data)))
  }
  db.prepare('DELETE FROM locations WHERE folder=?').run(pathKey(second))
  assert.throws(() => poll({ ...query, root: second }), { code: 'PROJECT_UNAVAILABLE' })
  const tree = path.dirname(root)
  db.prepare('INSERT INTO managed_trees VALUES(?,?)').run(pathKey(tree), tree)
  assert.equal(poll().entrySource, 'tree')
  db.prepare('INSERT INTO tree_exclusions VALUES(?,?,?)').run(pathKey(tree), pathKey(root), root)
  assert.equal(poll().entrySource, 'excluded')
  assert.equal(reader.isTransaction, false)
})

test('WAL 写入发生在本次读事务中时，下一帧准确更新，空闲帧不再重新准备任务列表', t => {
  const { db, reader, create, panel } = fixture(t)
  const { requestId } = create('初始内容')
  const prepare = reader.prepare.bind(reader)
  let prepared = 0
  let commit = false
  t.mock.method(reader, 'prepare', sql => {
    if (/ORDER BY r.state='queued'/.test(sql)) prepared++
    const statement = prepare(sql)
    if (sql === 'PRAGMA main.data_version') {
      const get = statement.get.bind(statement)
      t.mock.method(statement, 'get', () => {
        if (commit) {
          commit = false
          assert.equal(reader.isTransaction, true)
          db.prepare('UPDATE requests SET goal=? WHERE id=?').run('已提交内容', requestId)
        }
        return get()
      })
    }
    return statement
  })
  const poll = panel()
  assert.equal(poll().tasks[0].goal, '初始内容')
  assert.equal(prepared, 1)
  commit = true
  assert.equal(poll().tasks[0].goal, '初始内容')
  assert.equal(prepared, 1)
  assert.equal(poll().tasks[0].goal, '已提交内容')
  assert.equal(prepared, 2)
})

test('未变任务仍刷新宿主，关闭读取立即清除旧观测，相同任务改绑用户也不能继承', async t => {
  const { db, query, create, panel } = fixture(t)
  const { requestId } = create('核对状态')
  let now = 100
  let count = 0
  const poll = panel({
    ttl: 10, now: () => now,
    readThread: () => ({ state: 'running', model: 'model-' + ++count }),
  })
  const agent = (params = query, host = true) => poll(params, host).tasks[0].agents[0]
  assert.equal(agent().live.state, 'unavailable')
  await flush()
  assert.equal(agent().live.model, 'model-1')
  now += 10
  assert.equal(agent().live.state, 'unavailable')
  await flush()
  assert.equal(agent().live.model, 'model-2')
  assert.ok(!Object.hasOwn(agent(query, false), 'live'))
  assert.equal(agent().live.state, 'unavailable')
  await flush()
  assert.equal(agent().live.model, 'model-3')
  db.prepare('UPDATE bot_requests SET user_id=? WHERE request=?').run('other', requestId)
  assert.equal(agent({ ...query, viewerId: 'other' }).live.state, 'unavailable')
  assert.deepEqual(poll(query).tasks, [])
})

test('普通面板复用队列读取后，仍按重叠工作区、跨项目及先后顺序显示等待数量', t => {
  const { db, root, query, panel } = fixture(t)
  const nested = path.join(root, 'child')
  const { tag } = identify(db, { root: nested, identity: '["test-env","nested"]', repository: null })
  start(db, tag, 'child', { goal: '子项目占用' }, [nested])
  const { selected } = query
  const ids = [root, path.join(root, 'elsewhere'), nested].map((dir, i) =>
    start(db, selected, 'controller', { goal: '按顺序等待 ' + i }, [dir]).id)
  const view = panel()({ selected, root })
  assert.deepEqual(view.tasks.map(job => job.id), ids)
  for (const task of view.tasks) {
    const expected = status(db, selected, null, task.id)
    assert.deepEqual(task.owners, ['前方 ' + expected.ahead + ' 项需求'])
  }
})

test('看板同名文本仍逐任务检查私有标识，相同大小的文件覆写也要重新核对', t => {
  const { db, root, reader, context, create } = fixture(t)
  const visible = create('sample-worker')
  const hidden = create('sample-worker', { owner: 'sample-worker' })
  create('另一用户内容', { userId: 'other' })
  const read = () => boardTasks(reader, context)
  const first = read()
  assert.equal(first.length, 2)
  assert.equal(first.find(r => r.id === visible.requestId).title, 'sample-worker')
  assert.equal(first.find(r => r.id === hidden.requestId).title, '含敏感信息，已隐藏')
  assert.ok(first.every(r => r.artifact === visible.artifact))
  writeFileSync(path.join(root, 'work.txt'), 'two')
  const second = read()
  assert.ok(second.every(r => r.artifact && r.artifact !== visible.artifact))
  db.prepare('UPDATE requests SET goal=? WHERE id=?').run('token=example', visible.requestId)
  assert.doesNotMatch(JSON.stringify(read()), /token=example|另一用户内容/)
})

test('未决切换在仅查需求和跨需求按环境及线程核对时分别保持原语义', t => {
  const { db, create } = fixture(t)
  const { requestId } = create('发起切换')
  const other = create('等待切换').requestId
  const binding = { environmentId: 'sample-env', threadId: 'sample-thread' }
  const operation = db.prepare("INSERT INTO bot_operations VALUES(?,?,'sample-owner',?,'test',?,1,'test')")
  operation.run(requestId, 'change', 'host.switch', JSON.stringify({ binding, plan: { state: 'ready' } }))
  const expected = { requestId, planId: 'change' }
  assert.deepEqual(pendingSwitch(db, requestId), expected)
  assert.equal(pendingSwitch(db, other), null)
  assert.equal(pendingSwitch(db, other, { environmentId: binding.environmentId }), null)
  assert.equal(pendingSwitch(db, other, { ...binding, threadId: 'different' }), null)
  assert.deepEqual(pendingSwitch(db, other, binding), expected)
  operation.run(requestId, 'check', 'host.verify', JSON.stringify({ planId: 'change', check: { state: 'confirmed' } }))
  assert.equal(pendingSwitch(db, requestId), null)
  assert.equal(pendingSwitch(db, other, binding), null)
})
