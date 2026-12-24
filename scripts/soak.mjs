#!/usr/bin/env node
// A foreground, local workload. Never import the T3 CLI, a provider or a shell.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { board } from '../src/board.mjs'
import { createPanelLive } from '../src/panel-live.mjs'
import { readPreferences, writePreference } from '../src/preference-store.mjs'
import { identify } from '../src/projects.mjs'
import { editMemories, encodeMemories, parseMemories, recallMemories } from '../src/role-memory.mjs'
import { createRole, readRoleFile, writeRoleFile } from '../src/role-store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome, taskHomePath, taskPathStat } from '../src/task-store.mjs'
import { runTask } from '../src/tasks.mjs'

const usage = `node scripts/soak.mjs --dir <new-directory> (--seconds <N> | --cycles <N>) [--interval-ms <N>]`
function check(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code })
}

function parse() {
  const options = Object.fromEntries(['dir', 'seconds', 'interval-ms', 'cycles'].map(k => [k, { type: 'string' }]))
  const { tokens, values: v } = parseArgs({ options, tokens: true })
  check(tokens.length === Object.keys(v).length && v.dir?.trim() &&
    (v.seconds === undefined) !== (v.cycles === undefined), 'INVALID_ARGUMENT')
  const number = (s, max) => {
    check(/^[1-9]\d*$/u.test(s) && Number(s) <= max, 'INVALID_ARGUMENT')
    return Number(s)
  }
  const seconds = v.seconds === undefined ? null : number(v.seconds, Math.floor(Number.MAX_SAFE_INTEGER / 1000))
  const cycles = v.cycles === undefined ? null : number(v.cycles, Number.MAX_SAFE_INTEGER)
  const intervalMs = v['interval-ms'] === undefined ? (cycles ? 0 : 2000) : number(v['interval-ms'], 2147483647)
  return { dir: v.dir, settings: { seconds, cycles, intervalMs } }
}

// Claim an entirely new directory. An existing empty folder also fails.
// No recursive creation and no cleanup of caller-owned paths.
function createDirectory(name) {
  const dir = taskHomePath(name)
  check(dir && !/[\p{Cc}\p{Cf}]/u.test(name), 'UNSAFE_DIRECTORY')
  for (let parent = path.dirname(dir); ; parent = path.dirname(parent)) {
    check(taskPathStat(parent)?.isDirectory(), 'PARENT_REQUIRED')
    if (parent === path.dirname(parent)) break
  }
  mkdirSync(dir, { mode: 0o700 })
  const original = taskPathStat(dir)
  return {
    dir,
    checkOwner() {
      const now = taskPathStat(dir)
      check(now?.isDirectory() && now.ino === original.ino && now.dev === original.dev, 'DIRECTORY_CHANGED')
    },
  }
}

function makeReports(output, settings) {
  const initial = process.memoryUsage()
  const startedAt = Date.now()
  const start = performance.now()
  const elapsed = () => performance.now() - start
  const peaks = { rss: initial.rss, heapUsed: initial.heapUsed }
  const report = {
    schema: 1, offline: true, simulatedHost: true, settings, status: 'running', phase: 'setup',
    startedAt: new Date(startedAt).toISOString(), cycles: 0, errors: 0,
    checks: { roleWrites: 0, roleReads: 0, preferenceWrites: 0, scopeChecks: 0,
      taskWrites: 0, replayChecks: 0, databaseReopens: 0, panelReads: 0,
      simulatedDisconnects: 0, recoveries: 0, integrityChecks: 0 },
    maxCycleMs: 0, maxStartGapMs: 0,
  }
  let last = -Infinity
  function publish(name) {
    output.checkOwner()
    const file = path.join(output.dir, name)
    const temp = file + '.tmp'
    writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  }
  function sample(force = false) {
    const current = process.memoryUsage()
    for (const key of Object.keys(peaks)) peaks[key] = Math.max(peaks[key], current[key])
    if (!force && elapsed() - last < 15000) return
    const now = Date.now()
    report.checkedAt = new Date(now).toISOString()
    report.wallMs = now - startedAt
    report.elapsedMs = Math.floor(elapsed())
    report.cpuMicros = process.cpuUsage()
    report.memoryBytes = Object.fromEntries(Object.keys(peaks).map(key => [key, {
      start: initial[key], current: current[key], peak: peaks[key], delta: current[key] - initial[key],
    }]))
    last = elapsed()
    publish('progress.json')
    if (report.status !== 'running') publish('result.json')
  }
  return { report, sample }
}

function personalChecks(dir, checks) {
  const home = path.join(dir, 'personal')
  const name = '样例'
  const part = 'a'.repeat(64)
  const context = { userId: 'user-a', environmentId: 'test', projectId: 'project-a', threadId: 'thread-a' }
  createRole(home, name, '测试编辑')
  const rule = { source: 'currentThread' }
  writePreference(home, context, { scope: 'global', role: 'lead', rule, expectedRevision: 0 })
  let previous = readRoleFile(home, name, part).revision
  let revision = 0
  return number => {
    const current = readRoleFile(home, name, part)
    check(current.revision === previous, 'ROLE_REVISION')
    const text = '当前轮次 ' + number
    const updated = editMemories(parseMemories(current.text), {
      op: number === 1 ? 'remember' : 'correct', key: '轮次', text,
    })
    const saved = writeRoleFile(home, name, part, { text: encodeMemories(updated), expectedRevision: previous })
    previous = saved.revision
    checks.roleWrites++
    const observed = readRoleFile(home, name, part)
    const hits = recallMemories(parseMemories(observed.text), '轮次', { matchesOnly: true })
    check(observed.revision === previous && hits.length === 1 && hits[0].text === text &&
      !readRoleFile(home, name, 'shared').text, 'ROLE_RECALL')
    checks.roleReads++

    const model = 'model-' + number % 2
    const change = { scope: 'thread', role: 'review', rule: { instanceId: 'example', model }, expectedRevision: revision }
    const savedPrefs = writePreference(home, context, change)
    check(savedPrefs.revisions.thread === ++revision, 'PREFERENCE_REVISION')
    checks.preferenceWrites++
    const here = readPreferences(home, context)
    const other = readPreferences(home, { ...context, threadId: 'thread-b' })
    const guest = readPreferences(home, { ...context, userId: 'user-b' })
    check(here.policies.thread?.roles.review?.model === model && !other.policies.thread &&
      other.policies.global?.roles.lead?.source === rule.source && !Object.keys(guest.policies).length,
    'PREFERENCE_SCOPE')
    checks.scopeChecks++
  }
}

// Advance a private TTL clock only. The duration and resource samples always
// use the process's actual clocks. Each frame comes from the scoped DB view.
function liveChecks(checks) {
  let clock = Date.now(), online = true
  const feed = createPanelLive({
    now: () => clock, ttl: 1000, readThread: async (threadId, projectId, parentThreadId) => {
      if (!online) throw new Error('synthetic outage')
      return { threadId, projectId, parentThreadId, state: 'running', model: 'offline-example' }
    },
  })
  return async ({ data, links }, id) => {
    const job = data.tasks[0]
    check(data.tasks.length === 1 && job.id === id && job.bot?.holdsWrite && links.length === 1, 'PANEL_SCOPE')
    checks.panelReads++
    const read = async available => {
      clock += 1200
      online = available
      feed(data, links)
      await setImmediate()
      return feed(data, links).tasks[0].agents[0].live
    }
    const up = await read(true)
    check(up?.state === 'running' && up.model === 'offline-example' && up.checkedAt, 'PANEL_LINK')
    const down = await read(false)
    check(down?.state === 'unavailable' && down.model === null && down.checkedAt === up.checkedAt &&
      job.bot.holdsWrite, 'PANEL_OFFLINE')
    checks.simulatedDisconnects++
    const back = await read(true)
    check(back?.state === 'running' && back.checkedAt > up.checkedAt && back.model === up.model, 'PANEL_RECOVERY')
    checks.recoveries++
  }
}

async function exercise(output, settings, { report, sample }) {
  const { dir } = output
  const { checks } = report
  const home = path.join(dir, 'tasks')
  const root = path.join(dir, 'project')
  mkdirSync(root, { mode: 0o700 })
  writeFileSync(path.join(root, 'sample.txt'), 'offline', { flag: 'wx', mode: 0o600 })
  const personal = personalChecks(dir, checks)
  const live = liveChecks(checks)
  await prepareTaskHome(home, { install: installTaskSchema })
  let db = openTaskHome(home), reader
  try {
    const identity = JSON.stringify(['test', 'project-a'])
    const { tag: project } = identify(db, { root, identity, repository: null })
    const ctx = { root, project, userId: 'user-a', owner: 'thread-a' }
    const view = { root, selected: project, viewerId: ctx.userId }
    const send = message => runTask(db, ctx, message)
    const start = { v: 1, op: 'request.start', operationId: 'start',
      input: { goal: '本机持续运行验证', criteria: ['记录一致'], paths: ['sample.txt'] } }
    const first = send(start)
    const { requestId } = first
    check(first.state === 'active' && !first.mayDispatch, 'TASK_START')
    let revision = first.revision
    function reopen() {
      reader?.close()
      db.close()
      db = openTaskHome(home)
      reader = openTaskHome(home, { readOnly: true })
      const again = send(start)
      check(again.reused && !again.mayDispatch && again.requestId === requestId &&
        again.revision === revision, 'TASK_START_REPLAY')
      checks.databaseReopens++
    }
    const begin = performance.now()
    let previous = begin
    const stop = settings.seconds ? begin + settings.seconds * 1000 : Infinity
    do {
      output.checkOwner()
      const tick = performance.now()
      const n = report.cycles + 1
      report.maxStartGapMs = Math.max(report.maxStartGapMs, Math.round(tick - previous))
      previous = tick
      report.phase = 'personal'
      personal(n)
      report.phase = 'task'
      if ((n - 1) % 20 === 0) reopen()
      const checkpoint = { v: 1, op: 'request.checkpoint', requestId, operationId: 'save-' + n,
        expectedRevision: revision, input: { done: ['核对轮次 ' + n], pending: [], locations: ['sample.txt'], next: '刷新面板' } }
      const saved = send(checkpoint)
      check(!saved.reused && !saved.mayDispatch && saved.revision === ++revision, 'TASK_WRITE')
      checks.taskWrites++
      const replay = send(checkpoint)
      check(replay.reused && !replay.mayDispatch && replay.revision === revision &&
        replay.appliedRevision === revision, 'TASK_REPLAY')
      checks.replayChecks++
      const status = runTask(reader, ctx, { v: 1, op: 'request.status', requestId })
      check(status.state === 'active' && status.revision === revision && status.artifact === first.artifact &&
        status.progress?.done[0] === checkpoint.input.done[0], 'TASK_READBACK')
      report.phase = 'panel'
      await live(board(reader, view), requestId)
      if ((n - 1) % 20 === 0) {
        const hidden = board(reader, { ...view, viewerId: 'user-b' })
        check(!hidden.data.tasks.length && !hidden.links.length, 'PANEL_ISOLATION')
      }
      report.cycles++
      report.maxCycleMs = Math.max(report.maxCycleMs, Math.ceil(performance.now() - tick))
      report.phase = 'running'
      sample(n === 1)
      if (n === settings.cycles) break
      const next = Math.min(tick + settings.intervalMs, stop)
      while (next > performance.now()) {
        await setTimeout(Math.min(15000, Math.ceil(next - performance.now())))
        sample()
      }
    } while (performance.now() < stop)

    report.phase = 'integrity'
    reopen()
    const closed = send({ v: 1, op: 'request.cancel', requestId, operationId: 'end', expectedRevision: revision,
      input: { reason: '隔离验证已结束', stopped: true } })
    const final = board(reader, view).data.tasks[0]
    check(closed.state === 'cancelled' && final?.state === 'cancelled' && final.bot?.holdsWrite === false,
      'TASK_RELEASE')
    check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      !db.prepare('PRAGMA foreign_key_check').get() &&
      db.prepare('SELECT count(*) AS n FROM requests').get().n === 1 &&
      db.prepare('SELECT count(*) AS n FROM bot_operations').get().n === report.cycles + 2,
    'JOURNAL_INTEGRITY')
    checks.integrityChecks++
  } finally {
    if (reader?.isOpen) reader.close()
    if (db?.isOpen) db.close()
  }
}

const safeCode = e => typeof e.code === 'string' && /^[A-Z_0-9]{1,64}$/.test(e.code) ? e.code : 'UNEXPECTED_FAILURE'
async function main() {
  const { dir, settings } = parse()
  const output = createDirectory(dir)
  const monitor = makeReports(output, settings)
  const { report, sample } = monitor
  try {
    sample(true)
    await exercise(output, settings, monitor)
    report.status = 'passed'
    report.phase = 'complete'
  } catch (e) {
    report.status = 'failed'
    report.error = safeCode(e)
    report.errors++
    process.exitCode = 1
  }
  sample(true)
  console.log(JSON.stringify(report))
}

if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage)
else main().catch(e => {
  console.error(JSON.stringify({ status: 'failed', errors: 1, error: safeCode(e), usage }))
  process.exitCode = 2
})
