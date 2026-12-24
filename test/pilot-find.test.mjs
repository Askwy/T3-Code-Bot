import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { learn, updateLesson } from '../src/memory.mjs'
import { identify } from '../src/projects.mjs'
import { openStore } from '../src/store.mjs'
import { prepareTaskHome } from '../src/task-migration.mjs'
import { installTaskSchema, openTaskHome } from '../src/task-store.mjs'

const source = realpathSync.native(fileURLToPath(new URL('../', import.meta.url)))
const cli = path.join(source, 'src', 'cli.mjs')
const phrase = '更新后以前的存档打不开了'
const shared = { conditions: '旧版本存档兼容问题', practice: '先备份，再验证多版本读档。' }

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'bot-find-cli-'))
  const initial = lstatSync(dir, { bigint: true })
  t.after(() => {
    const resolved = realpathSync.native(dir)
    const now = lstatSync(dir, { bigint: true })
    assert.equal(resolved, dir)
    assert.equal(path.dirname(resolved), base)
    assert.ok(path.basename(dir).startsWith('bot-find-cli-'))
    assert.ok(now.isDirectory() && now.dev === initial.dev && now.ino === initial.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const root = path.join(dir, '工程 甲')
  const other = root + '另一个项目'
  const absent = path.join(dir, '未登记')
  const home = path.join(dir, '任务记录')
  const legacy = path.join(dir, '旧版记录')
  for (const folder of [root, other, absent]) mkdirSync(folder)
  // Only temporary user data. No inherited thread, provider CLI or credentials.
  const env = {
    HOME: dir, USERPROFILE: dir, PATH: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    T3CODE_HOME: path.join(dir, 'test-t3'), DYNAMIC_DEV_HOME: legacy,
    DYNAMIC_DEV_CODEX_DIR: path.join(dir, 'test-codex'),
  }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function call(args, expectedError) {
    const flags = ['--disable-warning=ExperimentalWarning', '--permission',
      '--allow-fs-read=' + source, '--allow-fs-read=' + dir]
    if (!args.includes('--demo')) flags.push('--allow-child-process', '--disable-warning=SecurityWarning')
    if (args[0] === 'find') flags.push('--allow-fs-write=' + legacy)
    const r = spawnSync(process.execPath, [...flags, cli, ...args], {
      cwd: root, env, windowsHide: true, timeout: 10000, encoding: 'utf8',
    })
    assert.ifError(r.error)
    assert.equal(r.signal, null)
    assert.equal(r.status, expectedError ? 2 : 0, r.stderr || r.stdout)
    if (expectedError) {
      assert.equal(r.stdout, '')
      const result = JSON.parse(r.stderr)
      assert.equal(result.error, expectedError)
      assert.ok(!r.stderr.includes(dir))
      return result
    }
    assert.equal(r.stderr, '')
    return args[0] === 'find' || args.includes('--json') ? JSON.parse(r.stdout) : r.stdout.trimEnd()
  }
  const search = (...opts) => call(['bot', 'find', ...opts])
  function populate(db) {
    const a = identify(db, { root, identity: null, repository: null }).tag
    const b = identify(db, { root: other, identity: null, repository: null }).tag
    const data = { tags: ['读档', '兼容'], conditions: '旧版存档添加字段', practice: '为旧字段提供默认值',
      evidence: '本项目测试', source: '本机案例' }
    const item = learn(db, a, { ...data, title: '项目甲的旧版读档', portable: {
      conditions: '甲方通用读档兼容', practice: '甲方做法',
    } })
    updateLesson(db, a, item.id, 'assess', { revision: 1, source: '另一案例', outcome: '复测成功',
      useful: true, qualityHeld: true, missed: '无遗漏', rework: '无返工' })
    const fromB = learn(db, b, { ...data, title: '项目乙的私有旧版存档', tags: ['PRIVATE-tag'],
      conditions: 'PRIVATE-condition', practice: 'PRIVATE-practice', evidence: 'PRIVATE-evidence',
      source: other, portable: shared })
    learn(db, b, { ...data, title: 'PRIVATE-没有共享的读档兼容记录' })
    return [a, b, fromB.id, item.id]
  }
  return { call, search, populate, root, other, absent, home, legacy, env }
}

test('B09 命令行 · 脱敏演示的口语匹配、跨项目、无匹配与无隐式任务库', t => {
  const { call, search, root, legacy, env } = fixture(t)
  const demo = search('--demo', phrase, '--json')
  assert.equal(demo.demo, true)
  assert.equal(demo.cross, false)
  assert.equal(demo.matches.length, 1)
  assert.match(demo.matches[0].item.title, /存档/)
  assert.ok(demo.matches[0].reasons.length)
  assert.ok(['存档', '兼容', '读档'].every(keyword => demo.terms.includes(keyword)))
  assert.match(search('--demo', '界面很卡'), /示例[\s\S]*卡顿[\s\S]*命中/)
  const cross = search('--demo', phrase, '--cross', '--json')
  assert.equal(cross.cross, true)
  assert.equal(cross.matches.length, 1)
  assert.deepEqual(Object.keys(cross.matches[0].item).sort(), ['conditions', 'practice'])
  assert.doesNotMatch(JSON.stringify(cross), /内部|private|demo-a|demo-b/)
  assert.match(search('--demo', 'not_found_7821'), /没有匹配/)
  assert.deepEqual(search('--demo', 'not_found_7821', '--json').matches, [])
  call(['bot', 'find', phrase], 'HOME_REQUIRED')
  call(['bot', 'find', '--demo', phrase, '--root', root], 'INVALID_ARGUMENT')
  call(['bot', 'find', '--demo', phrase, '--home', legacy], 'INVALID_ARGUMENT')
  for (const key of ['DYNAMIC_DEV_HOME', 'T3CODE_HOME', 'DYNAMIC_DEV_CODEX_DIR']) assert.equal(existsSync(env[key]), false)
})

test('B09 命令行 · 版本 4 的当前项目、通用摘要和模糊目录严格隔离', async t => {
  const { call, search, populate, root, other, absent, home, legacy } = fixture(t)
  await prepareTaskHome(home, { install: installTaskSchema })
  let db = openTaskHome(home)
  let privateFields
  try { privateFields = populate(db) } finally { db.close() }
  const file = path.join(home, 'state.sqlite')
  const before = readFileSync(file)
  const scope = ['--home', home, '--root', root]
  const a = search(phrase, ...scope, '--json')
  assert.equal(a.demo, false)
  assert.equal(a.cross, false)
  assert.deepEqual(a.matches.map(m => m.item.title), ['项目甲的旧版读档'])
  assert.match(search(phrase, ...scope), /本项目经验[\s\S]*常用[\s\S]*命中/)
  assert.doesNotMatch(JSON.stringify(a), /PRIVATE|项目乙/)
  assert.deepEqual(search(phrase, '--home', home, '--json'), a)
  const b = search(phrase, '--home', home, '--root', other, '--json')
  assert.match(JSON.stringify(b), /项目乙/)
  assert.doesNotMatch(JSON.stringify(b), /项目甲|甲方通用/)
  const cross = search(phrase, ...scope, '--cross', '--json')
  const text = search(phrase, ...scope, '--cross')
  assert.deepEqual(cross.matches.map(m => m.item), [shared])
  assert.ok(cross.matches[0].reasons.every(reason => /通用/.test(reason)))
  assert.match(text, /跨项目通用做法/)
  for (const marker of [...privateFields, '项目甲', '项目乙', 'PRIVATE', '甲方通用', root, other]) {
    assert.ok(!JSON.stringify(cross).includes(marker) && !text.includes(marker), marker)
  }
  assert.deepEqual(search('not_found_7821', ...scope, '--cross', '--json').matches, [])
  for (const extra of [[], ['--cross']]) {
    call(['bot', 'find', phrase, '--home', home, '--root', absent, ...extra], 'PROJECT_UNAVAILABLE')
  }
  assert.deepEqual(readFileSync(file), before)
  assert.equal(existsSync(legacy), false)
  // Create an identity-only project for which this terminal has no matching
  // T3 context, and a second unbound project for the original directory.
  db = openTaskHome(home)
  try {
    const restricted = identify(db, { root: absent, identity: 'fixture/other-thread', repository: null })
    learn(db, restricted.tag, {
      title: 'PRIVATE-T3-旧版存档', tags: ['兼容'], conditions: 'PRIVATE', practice: 'PRIVATE',
      evidence: 'PRIVATE', source: 'PRIVATE',
    })
    db.prepare('INSERT INTO projects(tag,root,identity,created) VALUES(?,?,NULL,?)').run('duplicate', root, 'now')
  } finally { db.close() }
  const denial = call(['bot', 'find', phrase, '--home', home, '--root', absent, '--json'], 'PROJECT_UNAVAILABLE')
  assert.doesNotMatch(JSON.stringify(denial), /PRIVATE|other-thread/)
  call(['bot', 'find', phrase, ...scope, '--json'], 'PROJECT_UNAVAILABLE')
  call(['bot', 'find', phrase, ...scope, '--cross'], 'PROJECT_UNAVAILABLE')
})

test('旧版命令行 · find 保留条目数组，--explain 才添加命中原因', t => {
  const { call, populate, legacy, root } = fixture(t)
  const db = openStore(legacy)
  try { populate(db) } finally { db.close() }
  const args = ['find', phrase, '--root', root]
  for (const extra of [[], ['--cross']]) {
    const results = call([...args, ...extra])
    const explained = call([...args, ...extra, '--explain'])
    assert.ok(Array.isArray(results) && results.length === 1)
    assert.deepEqual(explained.matches.map(m => m.item), results)
    assert.ok(explained.terms.includes('存档'))
    assert.ok(explained.matches[0].reasons.length)
    if (extra.length) {
      assert.deepEqual(results, [shared])
      assert.doesNotMatch(JSON.stringify(explained), /PRIVATE|项目甲|项目乙/)
    }
  }
})
