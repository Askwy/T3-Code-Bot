import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readPreferences, validatePreferenceRule, writePreference } from '../src/preference-store.mjs'
import { openStore } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'

const context = {
  userId: 'private-user', environmentId: 'private-environment',
  projectId: 'private-project', threadId: 'private-thread',
}
const rule = { instanceId: 'cloud-a', model: 'provider/next', options: { effort: 'high', thinking: false } }
const change = { role: 'review', scope: 'project', expectedRevision: 0, rule }
const empty = { policies: {}, revisions: { global: 0, project: 0, thread: 0 } }
const name = 'bot-preferences.sqlite'
const conflict = 'PREFERENCE_REVISION_CONFLICT'
const invalid = 'PREFERENCE_STORE_INVALID'
const unsafe = 'PREFERENCE_HOME_UNSAFE'

function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const home = mkdtempSync(path.join(parent, 'bot-private-偏好 #'))
  const identity = lstatSync(home, { bigint: true })
  t.after(() => {
    assert.equal(realpathSync.native(home), home)
    assert.equal(path.dirname(home), parent)
    const now = lstatSync(home, { bigint: true })
    assert.ok(now.isDirectory() && !now.isSymbolicLink() && now.dev === identity.dev && now.ino === identity.ino)
    rmSync(home, { recursive: true, maxRetries: 3 })
  })
  return { home, file: path.join(home, name) }
}

function fails(fn, code) {
  assert.throws(fn, error => {
    assert.equal(error.code, code)
    assert.doesNotMatch(error.message, /private-|sensitive|invisible/)
    return true
  })
}

function rejectBoth(home, code) {
  fails(() => readPreferences(home, context), code)
  fails(() => writePreference(home, context, change), code)
}

test('偏好 · 空目录只读不建库，首次写入也需版本匹配，拒绝不存在或特殊目录', t => {
  const { home } = fixture(t)
  assert.deepEqual(readPreferences(home, context), empty)
  fails(() => writePreference(home, context, { ...change, expectedRevision: 1 }), conflict)
  for (const input of [undefined, null, '', ':memory:', path.join(home, 'private-missing')]) rejectBoth(input, unsafe)
  assert.deepEqual(readdirSync(home), [])
})

test('偏好 · 全局、项目、线程使用独立修订，身份和环境不能串读，目录参数不会明文记录', t => {
  const { home, file } = fixture(t)
  const global = { source: 'currentThread' }
  const thread = { source: 'projectDefault' }
  const set = (scope, role, rule) => writePreference(home, context, { scope, role, rule, expectedRevision: 0 })
  set('global', 'lead', global)
  set('project', 'review', rule)
  const output = set('thread', 'implement', thread)
  const read = patch => readPreferences(home, { ...context, ...patch })
  assert.deepEqual(output, {
    policies: { global: { roles: { lead: global } }, project: { roles: { review: rule } },
      thread: { roles: { implement: thread } } },
    revisions: { global: 1, project: 1, thread: 1 },
  })
  assert.deepEqual(read(), output)
  assert.deepEqual(read({ userId: 'other' }), empty)
  assert.deepEqual(read({ environmentId: 'other' }), empty)
  assert.deepEqual(read({ projectId: 'other' }), {
    policies: { global: output.policies.global }, revisions: { global: 1, project: 0, thread: 0 },
  })
  for (const threadId of ['other', undefined, null]) {
    assert.deepEqual(read({ threadId }), {
      policies: { global: output.policies.global, project: output.policies.project },
      revisions: { global: 1, project: 1, thread: 0 },
    })
  }
  fails(() => writePreference(home, { ...context, threadId: null }, { ...change, scope: 'thread' }),
    'PREFERENCE_THREAD_REQUIRED')
  output.policies.project.roles.review.options.effort = 'other'
  assert.equal(read().policies.project.roles.review.options.effort, 'high')
  assert.equal(rule.options.effort, 'high')
  const bytes = readFileSync(file)
  for (const identity of Object.values(context)) assert.equal(bytes.includes(identity), false)
  if (process.platform !== 'win32') assert.equal(lstatSync(file).mode & 0o077, 0)
  assert.deepEqual(readdirSync(home), [name])
})

test('偏好 · 清空只影响指定角色，最后一个清空后仍能拒绝过期写入', t => {
  const { home } = fixture(t)
  const set = (role, rule, expectedRevision) => writePreference(home, context, { ...change, role, rule, expectedRevision })
  const second = { instanceId: 'local', model: 'choice' }
  set('review', rule, 0)
  set('implement', second, 1)
  fails(() => set('review', null, 1), conflict)
  const single = set('review', null, 2)
  assert.deepEqual(single.policies, { project: { roles: { implement: second } } })
  assert.deepEqual(readPreferences(home, context), single)
  const cleared = set('implement', null, 3)
  assert.deepEqual(cleared, { policies: {}, revisions: { global: 0, project: 4, thread: 0 } })
  fails(() => set('lead', rule, 0), conflict)
  assert.deepEqual(readPreferences(home, context), cleared)
  assert.equal(set('lead', rule, 4).revisions.project, 5)
})

test('偏好 · 拒绝凭据、权限、附加字段和隐式取值，非法数据不会留下文件或回显', t => {
  const { home } = fixture(t)
  for (const ctx of [null, {}, { ...context, threadId: '' }, { ...context, userId: ' ' },
    { ...context, projectId: '\u202e' }, { ...context, permission: true }, { ...context, environmentId: false }]) {
    fails(() => readPreferences(home, ctx), 'INVALID_PREFERENCE_CONTEXT')
    fails(() => writePreference(home, ctx, change), 'INVALID_PREFERENCE_CONTEXT')
  }
  let invoked = false
  const getter = { get option() { invoked = true; return 'private-value' } }
  const list = [
    undefined, true, { source: 'selected' }, { source: 'projectDefault', ...rule }, { ...rule, owner: 'private-owner' },
    { alias: 'fake' }, { ...rule, options: null }, { ...rule, model: 'v1\nprivate-extra' },
    { ...rule, model: 'C:\\private-files\\config' }, { ...rule, instanceId: 'authorization=sensitive' },
    ...[getter, [], { x: 1 }, { x: 'Bearer sensitive' }, { x: '\u200b' }, { x: null }, { x: {} },
      JSON.parse('{"__proto__":true}'), { API_key: 'sensitive' }, { 'ＡＰＩ-key': 'sensitive' }, { runtimeMode: 'auto' },
      { snapshot: 'invisible' }, { permission_mode: true }, { maxCalls: '999' }, { budget: 'high' },
      { sandbox: false }, { userToken: 'sensitive' }, { authorization: 'sensitive' }, { vendorApiKey: 'sensitive' },
    ].map(options => ({ ...rule, options })),
  ]
  assert.equal(validatePreferenceRule(rule), rule)
  for (const item of list) fails(() => validatePreferenceRule(item), 'INVALID_PREFERENCE')
  const malformed = list.map(rule => ({ ...change, rule }))
  for (const item of [undefined, null, { ...change, role: 'other' }, { ...change, scope: 'request' },
    { ...change, snapshot: {} }, ...[-1, 1.5, undefined, Infinity, 2 ** 53].map(expectedRevision =>
      ({ ...change, expectedRevision })), ...malformed]) {
    fails(() => writePreference(home, context, item), 'INVALID_PREFERENCE')
  }
  assert.equal(invoked, false)
  assert.deepEqual(readdirSync(home), [])
})

test('偏好 · 与 v4 任务库并存，不改动 v4 主文件，也不会把错放的 v3 或数据库文件当作偏好', async t => {
  const { home, file } = fixture(t)
  const tasks = path.join(home, '任务')
  await prepareTaskHome(tasks, { install: installTaskSchema })
  const taskFile = path.join(tasks, 'state.sqlite')
  const bytes = readFileSync(taskFile)
  writePreference(tasks, context, change)
  assert.deepEqual(readPreferences(tasks, context).policies.project.roles.review, rule)
  assert.ok(readFileSync(taskFile).equals(bytes))
  openTaskHome(tasks, { readOnly: true }).close()
  const v3 = path.join(home, '旧库')
  openStore(v3).close()
  for (const content of [Buffer.alloc(0), Buffer.from('private-foreign'), bytes, readFileSync(path.join(v3, 'state.sqlite'))]) {
    writeFileSync(file, content)
    rejectBoth(home, invalid)
    assert.ok(readFileSync(file).equals(content))
  }
})

test('偏好 · 拒绝未知版本、额外触发器和被篡改的选型，失败时原样保留现场', t => {
  const { home, file } = fixture(t)
  for (const sql of [
    'PRAGMA user_version=2', 'PRAGMA application_id=0',
    'CREATE TRIGGER stray AFTER UPDATE ON preferences BEGIN DELETE FROM preferences; END',
    `UPDATE preferences SET roles='not-json'`,
    `UPDATE preferences SET roles='{"lead":{"source":"selected"}}'`,
    `UPDATE preferences SET roles='{"review":{"instanceId":"a","model":"b","options":{"apiKey":"invisible"}}}'`,
  ]) {
    writePreference(home, context, change)
    const db = new DatabaseSync(file)
    try { db.exec(sql) } finally { db.close() }
    const before = readFileSync(file)
    rejectBoth(home, invalid)
    assert.ok(readFileSync(file).equals(before))
    unlinkSync(file)
  }
})

test('偏好 · 拒绝目录链接、硬链接、旁文件链接和外来 WAL', t => {
  const { home, file } = fixture(t)
  const sub = path.join(home, 'private-dir')
  mkdirSync(sub)
  const alias = path.join(home, 'private-link')
  symlinkSync(sub, alias, process.platform === 'win32' ? 'junction' : 'dir')
  rejectBoth(alias, unsafe)
  assert.deepEqual(readdirSync(sub), [])
  const decoy = path.join(home, 'private-other')
  writeFileSync(decoy, 'private-original')
  linkSync(decoy, file)
  rejectBoth(home, unsafe)
  unlinkSync(file)
  writePreference(home, context, change)
  const before = readFileSync(file)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    linkSync(decoy, file + suffix)
    rejectBoth(home, unsafe)
    unlinkSync(file + suffix)
  }
  writeFileSync(file + '-wal', 'private-external')
  rejectBoth(home, invalid)
  assert.ok(readFileSync(file).equals(before))
  assert.equal(readFileSync(decoy, 'utf8'), 'private-original')
  assert.equal(readFileSync(file + '-wal', 'utf8'), 'private-external')
})

test('偏好 · 并发提交期间日志被删除可以重查，被改为链接仍须拒绝', t => {
  const { home, file } = fixture(t)
  const expected = writePreference(home, context, change)
  const journal = file + '-journal'
  const decoy = path.join(home, 'private-other')
  writeFileSync(decoy, 'private-original')
  const native = realpathSync.native
  for (const replace of [false, true]) {
    writeFileSync(journal, '')
    let seen = false
    const probe = t.mock.method(realpathSync, 'native', (name, ...args) => {
      if (name !== journal || seen) return native(name, ...args)
      seen = true
      unlinkSync(journal)
      if (replace) linkSync(decoy, journal)
      return decoy
    })
    try {
      if (replace) rejectBoth(home, unsafe)
      else assert.deepEqual(readPreferences(home, context), expected)
      assert.equal(seen, true)
      assert.equal(readFileSync(decoy, 'utf8'), 'private-original')
    } finally { probe.mock.restore() }
  }
})

test('偏好 · 并发首次创建和后续更新均只接受同一修订号的一次写入', async t => {
  const { home } = fixture(t)
  const module = new URL('../src/preference-store.mjs', import.meta.url)
  const script = [
    'import { writePreference } from ' + JSON.stringify(module.href),
    'const [ctx, change] = JSON.parse(process.argv[1])',
    'try { console.log(writePreference(process.cwd(), ctx, change).revisions.project) }',
    'catch (error) { console.log(error.code) }',
  ].join('\n')
  const env = { USERPROFILE: home, HOME: home, TEMP: home, TMP: home, TMPDIR: home }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  for (const expectedRevision of [0, 1]) {
    const children = Array.from({ length: 6 }, (_, i) => {
      const input = { ...change, rule: { ...rule, model: 'model-' + i }, expectedRevision }
      const child = spawn(process.execPath, [
        '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, JSON.stringify([context, input]),
      ], { cwd: home, windowsHide: true, env, timeout: 20000 })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { output += chunk })
      child.on('error', err => { output += err.code })
      return new Promise(resolve => child.on('close', () => resolve(output.trim())))
    })
    const results = await Promise.all(children)
    const success = String(expectedRevision + 1)
    assert.deepEqual([...results].sort(), [success, ...Array(5).fill(conflict)])
    const snapshot = readPreferences(home, context)
    assert.equal(snapshot.revisions.project, expectedRevision + 1)
    assert.equal(snapshot.policies.project.roles.review.model, 'model-' + results.indexOf(success))
  }
  assert.deepEqual(readdirSync(home), [name])
})
