import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { board } from '../src/board.mjs'
import { identify } from '../src/projects.mjs'
import { change, start, status } from '../src/queue.mjs'
import { learn, lesson } from '../src/memory.mjs'
import { openStore } from '../src/store.mjs'
import { runTask } from '../src/tasks.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'

test('bot task demo 只能读安装包文件，不需要磁盘库、写入或子进程', () => {
  const out = spawnSync(process.execPath, ['--permission', '--allow-fs-read=.', '--disable-warning=ExperimentalWarning',
    'src/cli.mjs', 'bot', 'task', 'demo', '--json'], {
    cwd: new URL('../', import.meta.url), windowsHide: true, encoding: 'utf8', timeout: 10000,
    env: { SystemRoot: process.env.SystemRoot, DYNAMIC_DEV_HOME: 'examples/demo.json' },
  })
  assert.ifError(out.error)
  assert.equal(out.status, 0, out.stderr)
  const result = JSON.parse(out.stdout)
  assert.equal(result.storage, 'memory')
  assert.equal(result.duplicateDispatch, false)
  assert.equal(result.staleAnswerRejected, true)
  assert.equal(result.state, 'completed')
})

test('B10 · 正式建表函数复制旧库，原队列、面板和经验不变，新旧需求按同一写入权交接', async t => {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent, 'bot-compat-'))
  const inode = lstatSync(base, { bigint: true })
  const root = path.join(base, '原工程')
  const from = path.join(base, 'original')
  const home = path.join(base, 'new')
  const source = path.join(from, 'state.sqlite')
  let db
  t.after(() => {
    if (db?.isOpen) db.close()
    assert.equal(realpathSync.native(base), base)
    assert.equal(path.dirname(base), parent)
    const now = lstatSync(base, { bigint: true })
    assert.ok(now.isDirectory() && now.dev === inode.dev && now.ino === inode.ino)
    rmSync(base, { recursive: true, maxRetries: 3 })
  })
  mkdirSync(root)
  writeFileSync(path.join(root, 'main.txt'), '原文件')
  db = openStore(from)
  const project = identify(db, { root, identity: null, repository: null }).tag
  const stored = learn(db, project, { title: '旧版本记录', tags: ['迁移'], conditions: '试点',
    practice: '先验收副本', evidence: '原样读取', source: '本机测试' })
  const old = start(db, project, 'old', { goal: '旧任务' }, [root])
  change(db, project, 'old', old.id, 'hold', { reason: '决定兼容范围' })
  const view = board(db, { root }).data
  const memory = lesson(db, project, stored.id)
  db.close()
  const originalBytes = readFileSync(source)
  const summary = await prepareTaskHome(home, { from, install: installTaskSchema })
  assert.equal(summary.schema, 4)
  assert.equal(summary.counts.requests, 1)
  assert.deepEqual(readFileSync(source), originalBytes)
  db = openTaskHome(home)
  assert.deepEqual(board(db, { root }).data, view)
  assert.deepEqual(lesson(db, project, stored.id), memory)
  const ctx = { root, project, userId: 'test', owner: 'new' }
  const next = runTask(db, ctx, { v: 1, op: 'request.start', operationId: 'new-entry',
    input: { goal: '新增任务', criteria: ['兼容'], paths: ['main.txt'] } })
  assert.equal(next.state, 'queued')
  change(db, project, 'old', old.id, 'resume', { checked: '原有任务可继续' })
  change(db, project, 'old', old.id, 'finish', { stopped: true, result: '旧版已交付', verified: ['已核对'] })
  assert.equal(status(db, project, ctx.owner, next.requestId).state, 'active')
  assert.throws(() => change(db, project, ctx.owner, next.requestId, 'cancel', { stopped: true, reason: '旧入口' }),
    /bot task/)
  db.close()
  db = openStore(home)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4)
  assert.equal(board(db, { root }).data.tasks.length, 2)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
  assert.deepEqual(readFileSync(source), originalBytes)
  db = openStore(from)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3)
  assert.equal(status(db, project, 'old', old.id).state, 'waiting')
  assert.deepEqual(board(db, { root }).data, view)
})
