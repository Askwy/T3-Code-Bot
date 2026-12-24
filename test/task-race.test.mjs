import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))

test('B01 · 十进程重复投递只登记一项需求，只有首次预约可以派工', async t => {
  const base = realpathSync.native(tmpdir())
  const temp = mkdtempSync(path.join(base, 'bot-task-race-'))
  t.after(() => {
    const resolved = realpathSync.native(temp)
    assert.equal(resolved, temp)
    assert.equal(path.dirname(resolved), base)
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 })
  })
  const home = path.join(temp, 'task home')
  const root = path.join(temp, '测试 工程')
  mkdirSync(root)
  const artifactFile = path.join(root, 'a.txt')
  writeFileSync(artifactFile, 'untouched\n')

  // Do not inherit T3CODE_THREAD_ID, CLI launchers, provider variables or
  // a real Git environment. Even accidental writes are confined to this fixture.
  const env = {
    HOME: temp, USERPROFILE: temp, PATH: temp, TEMP: temp, TMP: temp, TMPDIR: temp,
    T3CODE_HOME: path.join(temp, 't3'), DYNAMIC_DEV_HOME: path.join(temp, 'legacy'),
    DYNAMIC_DEV_CODEX_DIR: path.join(temp, 'codex'),
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  // Migration checks the real paths of all ancestors of the new task home.
  const args = [
    '--permission', '--allow-child-process', '--allow-fs-read=*', '--allow-fs-write=' + temp,
    cli, 'bot', 'task',
  ]
  async function batch(count, message, expectConflict = false) {
    const command = message ? ['-', '--home', home, '--root', root, '--actor', 'one'] : ['init', '--home', home]
    const jobs = Array.from({ length: count }, () => {
      const child = spawn(process.execPath, [...args, ...command], {
        cwd: root, env, windowsHide: true, timeout: 30000,
      })
      let stdout = '', stderr = '', error
      child.stdout.setEncoding('utf8').on('data', text => { stdout += text })
      child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
      child.on('error', err => { error = err })
      child.stdin.on('error', err => { error = err })
      const closed = new Promise(resolve => child.on('close', (code, signal) =>
        resolve({ code, signal, error, stdout, stderr })))
      return { child, closed }
    })

    // Release the input barrier only once all processes have started, and
    // let every worker exit before any assertion can trigger fixture cleanup.
    for (const { child } of jobs) child.stdin.end(message ? JSON.stringify(message) : '')
    const results = await Promise.all(jobs.map(job => job.closed))
    return results.map(({ code, signal, error, stdout, stderr }) => {
      assert.ifError(error)
      assert.equal(signal, null)
      if (expectConflict) {
        assert.notEqual(code, 0, stdout)
        assert.doesNotMatch(stderr, /ERR_ACCESS_DENIED|MODULE_NOT_FOUND|SQLITE_BUSY/)
        return
      }
      assert.equal(code, 0, stderr || stdout)
      return message && JSON.parse(stdout)
    })
  }

  await batch(1)
  const start = {
    v: 1, op: 'request.start', operationId: 'start-1',
    input: { goal: 'test', paths: ['a.txt'], criteria: ['test'] },
  }
  const starts = await batch(10, start)
  const first = starts.find(r => !r.reused)
  assert.equal(starts.filter(r => r.reused === false).length, 1)
  assert.equal(starts.filter(r => r.reused === true).length, 9)
  assert.ok(first.requestId && first.artifact && Number.isInteger(first.revision))
  assert.equal(first.state, 'active')
  assert.ok(starts.every(r => r.requestId === first.requestId))
  await batch(1, { ...start, input: { ...start.input, goal: 'different' } }, true)

  const reserve = {
    v: 1, op: 'attempt.reserve', operationId: 'send-1',
    requestId: first.requestId, expectedRevision: first.revision,
    input: { step: 'edit', attempt: 1, role: 'implement', artifact: first.artifact },
  }
  const reservations = await batch(10, reserve)
  assert.equal(reservations.filter(r => r.mayDispatch === true && r.reused === false).length, 1)
  assert.equal(reservations.filter(r => r.mayDispatch === false && r.reused === true).length, 9)
  assert.ok(reservations[0].attempt.id)
  assert.ok(reservations.every(r => r.attempt.id === reservations[0].attempt.id))
  await batch(1, { ...reserve, input: { ...reserve.input, step: 'another' } }, true)
  assert.equal(readFileSync(artifactFile, 'utf8'), 'untouched\n')
})
