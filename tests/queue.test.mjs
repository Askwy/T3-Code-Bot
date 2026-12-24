import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { openStore } from '../src/store.mjs'
import { identify } from '../src/projects.mjs'
import { change, queue, start, status, withProjectFree } from '../src/queue.mjs'

const done = { stopped: true, result: '改动已交付', verified: ['已核对真实输出'] }
const root = path.resolve('example')

function setup(t) {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const main = identify(db, { root, identity: 'main', repository: null })
  return { db, tag: main.tag }
}

test('队列覆盖项目身份和路径重叠，保留先来者顺序并避免相邻目录误判', t => {
  const { db, tag } = setup(t)
  const sub = path.join(root, 'module')
  const second = identify(db, { root: sub, identity: 'sub', repository: null })
  const adjacent = root + '-other'
  const third = identify(db, { root: adjacent, identity: 'third', repository: null })
  const first = start(db, tag, 'one', { goal: '修改主项目' }, [root])
  const next = start(db, second.tag, 'two', { goal: '改嵌套目录' }, [sub])
  const unrelated = start(db, third.tag, 'three', { goal: '相邻目录' }, [adjacent])
  const otherCheckout = start(db, tag, 'four', { goal: '同项目另一目录' }, [root, root + '-copy'])
  assert.equal(first.state, 'active')
  assert.equal(next.state, 'queued')
  assert.equal(next.blockedByOtherProject, true)
  assert.equal(unrelated.state, 'active')
  assert.equal(otherCheckout.ahead, 2)
  assert.throws(() => withProjectFree(db, second.tag, sub, () => {}), /未结束/)
  assert.throws(() => change(db, second.tag, 'two', next.id, 'finish', done), /排队/)
  change(db, tag, 'one', first.id, 'finish', done)
  assert.equal(status(db, second.tag, 'two', next.id).state, 'active')
  assert.equal(status(db, tag, 'four', otherCheckout.id).state, 'queued')
  change(db, second.tag, 'two', next.id, 'cancel', { stopped: true, reason: '结束' })
  assert.equal(status(db, tag, 'four', otherCheckout.id).state, 'active')
})

test('等待不释放写入权，接管保留检查点，旧主控和过期确认均不能操作', t => {
  const { db, tag } = setup(t)
  const first = start(db, tag, 'one', { goal: '修复存档', key: 'save' }, [root])
  const next = start(db, tag, 'two', { goal: '等待写入' }, [root])
  const progress = { done: ['已复现'], pending: ['旧版本'], locations: ['save.txt'], next: '复测' }
  change(db, tag, 'one', first.id, 'checkpoint', progress)
  const held = change(db, tag, 'one', first.id, 'hold', { reason: '等用户答复' })
  assert.equal(status(db, tag, 'two', next.id).state, 'queued')
  const transfer = { stopped: true, checked: '已核对所有写入者', revision: held.revision }
  const take = input => change(db, tag, 'new', first.id, 'takeover', input)
  assert.throws(() => take({ ...transfer, revision: first.revision }), /revision/)
  assert.throws(() => take({ ...transfer, stopped: false }), /停止/)
  const taken = take(transfer)
  assert.equal(taken.state, 'waiting')
  assert.deepEqual(taken.progress, progress)
  assert.throws(() => change(db, tag, 'one', first.id, 'cancel', { stopped: true, reason: '旧会话' }), /主控/)
  assert.throws(() => change(db, tag, 'new', first.id, 'finish', done), /恢复/)
  change(db, tag, 'new', first.id, 'resume', { checked: '已确认用户答复，复查当前成果' })
  change(db, tag, 'new', first.id, 'finish', done)
  assert.equal(status(db, tag, 'two', next.id).state, 'active')
  assert.equal(start(db, tag, 'one', { goal: '修复存档', key: 'save' }, [root]).state, 'completed')
  assert.equal(start(db, tag, 'two', { goal: '等待写入' }, [root]).id, next.id)
  assert.equal(change(db, tag, 'new', first.id, 'finish', done).state, 'completed')
  assert.throws(() => start(db, tag, 'one', { goal: '其他需求', key: 'save' }, [root]), /范围或风险不同/)
})

test('高风险或弱证据需要独立审查，关键缺口需要用户决定，失败时继续持权', t => {
  const { db, tag } = setup(t)
  const job = start(db, tag, 'self', { goal: '读旧存档', risk: 'high' }, [root])
  const finish = payload => change(db, tag, 'self', job.id, 'finish', payload)
  const review = { by: 'reviewer', independent: true, conclusion: '已验证历史样本' }
  assert.throws(() => finish(done), /独立审查/)
  assert.throws(() => finish({ ...done, review: { ...review, by: 'self' } }), /独立/)
  assert.throws(() => finish({ ...done, review, gaps: ['真机'] }), /用户/)
  assert.throws(() => finish({ ...done, review, stopped: false }), /停止/)
  assert.equal(queue(db, tag, 'self')[0].state, 'active')
  const result = finish({ ...done, review, gaps: ['真机'], userDecision: '已接受本轮缺口' })
  assert.deepEqual(result.outcome.review, review)
  const normal = start(db, tag, 'self', { goal: '最初范围很小' }, [root])
  assert.throws(() => change(db, tag, 'self', normal.id, 'finish', { ...done, weakEvidence: true }), /独立审查/)
})

test('多进程同时申请写入，只有一个成功，取消后依次接续', async t => {
  const base = realpathSync.native(os.tmpdir())
  const temp = mkdtempSync(path.join(base, 'dynamic-dev-race-'))
  t.after(() => {
    assert.equal(path.dirname(realpathSync.native(temp)), base)
    assert.equal(realpathSync.native(temp), temp)
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
  const env = { ...process.env, DYNAMIC_DEV_HOME: temp, T3CODE_HOME: path.join(temp, 't3') }
  delete env.T3CODE_THREAD_ID
  // Git discovery needs a subprocess, but a portable package also contains
  // an auto-starting desktop panel. Keep that executable out of this test.
  const flags = ['--permission', '--allow-child-process', '--allow-fs-read=' + path.dirname(cli),
    '--allow-fs-read=' + temp, '--allow-fs-write=' + temp]
  function submit(n) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...flags, cli, 'start', `需求${n}`, '--actor', `owner-${n}`], {
        cwd: temp, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      let error = ''
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
      child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk })
      child.on('error', reject)
      child.on('close', code => code === 0 ? resolve(output) : reject(new Error(error)))
    })
  }
  const children = await Promise.allSettled(Array.from({ length: 8 }, (_, n) => submit(n)))
  const results = children.map(child => {
    if (child.status === 'rejected') throw child.reason
    return JSON.parse(child.value)
  })
  assert.equal(results.filter(job => job.state === 'active').length, 1)
  const db = openStore(temp)
  try {
    const { tag } = db.prepare('SELECT tag FROM projects').get()
    const all = queue(db, tag, 'observer')
    assert.equal(all.length, 8)
    for (const job of all) {
      const { owner } = results.find(item => item.id === job.id)
      assert.equal(status(db, tag, owner, job.id).state, 'active')
      change(db, tag, owner, job.id, 'cancel', { stopped: true, reason: '测试结束' })
    }
    assert.deepEqual(queue(db, tag, 'observer'), [])
  } finally {
    db.close()
  }
})

test('新库并发切换 WAL 的瞬时占用可重试，只初始化一次且不重试实际事务或其他错误', t => {
  const base = realpathSync.native(os.tmpdir())
  const temp = mkdtempSync(path.join(base, 'dynamic-dev-wal-'))
  t.after(() => {
    assert.equal(realpathSync.native(temp), temp)
    assert.equal(path.dirname(temp), base)
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const exec = DatabaseSync.prototype.exec
  let attempts = 0, transactions = 0, failAt = 'setup'
  const busy = Object.assign(Error('busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
  const invalid = Object.assign(Error('invalid'), { code: 'ERR_SQLITE_ERROR', errcode: 26 })
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('journal_mode=WAL')) {
      attempts++
      if (failAt === 'other') throw invalid
      if (failAt === 'persistent' || (failAt === 'setup' && attempts <= 2)) throw busy
    }
    if (sql === 'BEGIN IMMEDIATE') {
      transactions++
      if (failAt === 'transaction') throw busy
    }
    return exec.call(this, sql)
  })
  const db = openStore(temp)
  try {
    assert.equal(attempts, 3)
    assert.equal(transactions, 1)
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 10000)
  } finally { db.close() }
  failAt = 'transaction'
  assert.throws(() => openStore(temp), e => e === busy)
  assert.equal(transactions, 2)
  failAt = 'other'
  attempts = 0
  assert.throws(() => openStore(temp), e => e === invalid)
  assert.equal(attempts, 1)
  failAt = 'persistent'
  attempts = 0
  assert.throws(() => openStore(temp), e => e === busy)
  assert.ok(attempts > 1 && attempts <= 10)
  assert.equal(transactions, 2)
})
