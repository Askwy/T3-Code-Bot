import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRole, listRoles, readRoleFile, writeRoleFile } from '../src/role-store.mjs'

const name = '小禾-2'
const soul = '你是项目编辑，先说结果。'
const note = '按项目记住，不在其他角色间传播。'
const project = 'a'.repeat(64)
const dummy = { text: note, expectedRevision: '0'.repeat(64) }

function change(home, part, text = note) {
  return { text, expectedRevision: readRoleFile(home, name, part).revision }
}

function document(result, text, role = name) {
  assert.match(result.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(result, { name: role, text, revision: result.revision })
  return result
}

test('凭据形态的名字不能写到角色目录，枚举时也不回显', t => {
  const { home } = fixture(t)
  const names = ['sk-' + 'fake123456', 'ghp_' + 'fake123456', 'github_pat_' + 'fake123456', 'xoxb-' + 'testsuite']
  for (const id of names) assert.throws(() => createRole(home, id, soul), { code: 'INVALID_ROLE_NAME' })
  assert.equal(existsSync(home), false)
  createRole(home, name, soul)
  mkdirSync(path.join(home, names[0]))
  writeFileSync(path.join(home, names[0], 'SOUL.md'), 'sample')
  assert.deepEqual(listRoles(home), [name])
})

function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(parent, 'role-private-'))
  const info = lstatSync(dir, { bigint: true })
  const home = path.join(dir, '个人 #试验', '角色')
  const profile = path.join(home, name)
  const gate = path.join(home, '.role.lock')
  t.after(() => {
    const now = lstatSync(dir, { bigint: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), parent)
    assert.ok(now.isDirectory() && !now.isSymbolicLink() && now.dev === info.dev && now.ino === info.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  return { dir, home, profile, gate, shared: path.join(profile, 'MEMORY.md'), settings: path.join(profile, 'SOUL.md') }
}

function fails(fn, code) {
  assert.throws(fn, err => {
    assert.equal(err.code, code)
    assert.doesNotMatch(err.message, /role-private-|个人 #试验|private-marker|小禾-2|SOUL\.md/)
    return true
  })
}

test('角色文件 · 查询无副作用，首次创建发布完整目录，重名不会覆盖', t => {
  const { dir, home, profile, settings, shared, gate } = fixture(t)
  assert.deepEqual(listRoles(home), [])
  fails(() => readRoleFile(home, name, 'shared'), 'ROLE_NOT_FOUND')
  fails(() => writeRoleFile(home, name, project, dummy), 'ROLE_NOT_FOUND')
  assert.deepEqual(readdirSync(dir), [])
  const created = createRole(home, name, soul)
  document(created, soul)
  assert.deepEqual(listRoles(home), [name])
  assert.equal(readFileSync(settings, 'utf8'), soul)
  assert.equal(readFileSync(shared, 'utf8'), '')
  fails(() => createRole(home, name, 'private-marker'), 'ROLE_EXISTS')
  assert.deepEqual(readRoleFile(home, name, 'soul'), created)
  document(readRoleFile(home, name, 'shared'), '')
  const missing = document(readRoleFile(home, name, project), '')
  assert.deepEqual(writeRoleFile(home, name, project, change(home, project, '')), missing)
  assert.deepEqual(readdirSync(profile).sort(), ['MEMORY.md', 'SOUL.md'])
  assert.equal(lstatSync(gate).size, 0)
  assert.deepEqual(readdirSync(home).sort(), ['.role.lock', name])
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(profile).mode & 0o077, 0)
    assert.equal(lstatSync(settings).mode & 0o077, 0)
  }
})

test('角色文件 · 角色、项目和共享文档隔离，旧修订拒绝，无改动不替换，清空移除明文', t => {
  const { home, profile, shared, settings } = fixture(t)
  const original = createRole(home, name, soul)
  createRole(home, 'A_b', '另一个角色')
  const first = change(home, project)
  const update = writeRoleFile(home, name, project, first)
  document(update, note)
  const file = path.join(profile, 'projects', project, 'MEMORY.md')
  assert.equal(readFileSync(file, 'utf8'), note)
  assert.deepEqual(readRoleFile(home, name, project), update)
  assert.equal(readFileSync(shared, 'utf8'), '')
  assert.equal(readFileSync(settings, 'utf8'), soul)
  document(readRoleFile(home, name, 'b'.repeat(64)), '')
  document(readRoleFile(home, 'A_b', project), '', 'A_b')
  fails(() => writeRoleFile(home, name, project, first), 'ROLE_REVISION_CONFLICT')
  const info = lstatSync(file, { bigint: true })
  const noChange = writeRoleFile(home, name, project, { text: note, expectedRevision: update.revision })
  assert.deepEqual(noChange, update)
  const after = lstatSync(file, { bigint: true })
  assert.equal(after.ino, info.ino)
  assert.equal(after.mtimeNs, info.mtimeNs)
  const changed = writeRoleFile(home, name, 'soul', { text: '新设定', expectedRevision: original.revision })
  assert.equal(readFileSync(settings, 'utf8'), changed.text)
  assert.deepEqual(readRoleFile(home, name, 'soul'), changed)
  writeRoleFile(home, name, 'shared', change(home, 'shared', '角色共享'))
  document(writeRoleFile(home, name, project, { text: '', expectedRevision: update.revision }), '')
  assert.equal(readFileSync(shared, 'utf8'), '角色共享')
  assert.equal(readFileSync(file, 'utf8'), '')
  assert.deepEqual(readdirSync(path.dirname(file)), ['MEMORY.md'])
})

test('角色文件 · 遗忘清空后旧请求不能复活记录，重复返回相同正文仍获得新修订', t => {
  const { home, gate, profile } = fixture(t)
  createRole(home, name, soul)
  for (const part of [project, 'shared', 'soul']) {
    const original = readRoleFile(home, name, part)
    const stale = { expectedRevision: original.revision, text: note }
    const recorded = writeRoleFile(home, name, part, stale)
    assert.deepEqual(recorded, readRoleFile(home, name, part))
    const restored = writeRoleFile(home, name, part, { text: original.text, expectedRevision: recorded.revision })
    assert.deepEqual(restored, readRoleFile(home, name, part))
    assert.equal(restored.text, original.text)
    assert.notEqual(restored.revision, original.revision)
    fails(() => writeRoleFile(home, name, part, stale), 'ROLE_REVISION_CONFLICT')
    const later = writeRoleFile(home, name, part, change(home, part))
    assert.notEqual(later.revision, recorded.revision)
    fails(() => writeRoleFile(home, name, part, {
      expectedRevision: recorded.revision, text: original.text,
    }), 'ROLE_REVISION_CONFLICT')
    const final = writeRoleFile(home, name, part, change(home, part, original.text))
    assert.notEqual(final.revision, restored.revision)
    assert.equal(final.text, original.text)
  }
  assert.equal(lstatSync(gate).size, 0)
  assert.equal(readFileSync(path.join(profile, 'projects', project, 'MEMORY.md'), 'utf8'), '')
  assert.equal(readFileSync(path.join(profile, 'MEMORY.md'), 'utf8'), '')
  assert.equal(readFileSync(path.join(profile, 'SOUL.md'), 'utf8'), soul)
})

test('角色文件 · 版本绑定个人目录、角色和项目，跨文档旧版本即使内容相同也不能写入', t => {
  const { home, dir } = fixture(t)
  const other = path.join(dir, '另一个用户-test')
  createRole(home, name, soul)
  createRole(home, '同事', soul)
  createRole(other, name, soul)
  const targets = [[home, name, project], [home, name, 'b'.repeat(64)], [home, name, 'shared'],
    [home, '同事', project], [other, name, project]]
  const empty = targets.map(args => document(readRoleFile(...args), '', args[1]).revision)
  assert.equal(new Set(empty).size, targets.length)
  for (const args of targets.slice(1)) {
    fails(() => writeRoleFile(...args, { expectedRevision: empty[0], text: note }), 'ROLE_REVISION_CONFLICT')
  }
  const sameText = targets.map((args, i) => writeRoleFile(...args, { text: soul, expectedRevision: empty[i] }).revision)
  const identity = readRoleFile(home, name, 'soul').revision
  assert.equal(new Set([...sameText, identity]).size, targets.length + 1)
  for (const [i, args] of targets.entries()) {
    fails(() => writeRoleFile(...args, { expectedRevision: identity, text: note }), 'ROLE_REVISION_CONFLICT')
    assert.equal(readRoleFile(...args).revision, sameText[i])
  }
  // Keep the parent spelling intact for case-sensitive Node permissions.
  const alias = process.platform === 'win32' ? path.join(dir, '另一个用户-TEST') : other
  assert.equal(readRoleFile(alias, name, project).revision, sameText[4])
})

test('角色文件 · 手工调整文件时间或以相同内容替换后需重新核对版本', t => {
  const { dir, home, settings } = fixture(t)
  const created = createRole(home, name, soul)
  const past = new Date('2001-02-03T04:05:06.000Z')
  utimesSync(settings, past, past)
  const touched = readRoleFile(home, name, 'soul')
  assert.notEqual(touched.revision, created.revision)
  const temp = path.join(dir, 'manual.md')
  writeFileSync(temp, soul)
  utimesSync(temp, past, past)
  renameSync(temp, settings)
  const replaced = readRoleFile(home, name, 'soul')
  assert.equal(replaced.text, soul)
  assert.notEqual(replaced.revision, touched.revision)
  fails(() => writeRoleFile(home, name, 'soul', { text: note, expectedRevision: touched.revision }), 'ROLE_REVISION_CONFLICT')
  assert.deepEqual(readRoleFile(home, name, 'soul'), replaced)
})

test('角色文件 · 外部 Markdown 编辑按原始字节重新校验，BOM 和换行可读，不覆盖手工修改', t => {
  const { home, settings, shared, gate } = fixture(t)
  const original = createRole(home, name, soul)
  unlinkSync(gate)
  const external = '\ufeff# 手工修改\r\n第二行'
  writeFileSync(settings, external)
  const manual = readRoleFile(home, name, 'soul')
  document(manual, external.slice(1))
  assert.notEqual(manual.revision, original.revision)
  fails(() => writeRoleFile(home, name, 'soul', { text: '另一版', expectedRevision: original.revision }), 'ROLE_REVISION_CONFLICT')
  assert.deepEqual(writeRoleFile(home, name, 'soul', { text: manual.text, expectedRevision: manual.revision }), manual)
  assert.equal(readFileSync(settings, 'utf8'), external)
  assert.equal(existsSync(gate), false)
  writeRoleFile(home, name, 'shared', change(home, 'shared'))
  assert.equal(readFileSync(shared, 'utf8'), note)
})

test('角色文件 · 拒绝目录穿越、设备名称、扩展名、控制符、假项目摘要和异常对象', t => {
  const { dir, home, profile } = fixture(t)
  for (const invalid of ['', ' ', '../private-marker', '.role.lock', 'abc:def', 'room.txt', 'aa.b', 'c:\\name',
    'CON', 'prN', 'COM1', 'lpt0', 'AUX', 'NUL', 'COM²', 'A\u202e', '阿\0甲', 'foo\n', '中'.repeat(33),
    ' abc', '/name', '_role', '人. ', null, {}, '\ud800']) {
    fails(() => createRole(home, invalid, soul), 'INVALID_ROLE_NAME')
    fails(() => readRoleFile(home, invalid, 'soul'), 'INVALID_ROLE_NAME')
  }
  for (const invalid of ['', 'private-marker\0', '\ud800', ' '.repeat(4), '禾'.repeat(5462)]) {
    fails(() => createRole(home, name, invalid), 'INVALID_ROLE_TEXT')
  }
  assert.deepEqual(readdirSync(dir), [])
  createRole(home, name, soul)
  for (const invalid of ['../private-marker', 'a'.repeat(63), project.toUpperCase(), project + '/t', 'home', {}, null]) {
    fails(() => readRoleFile(home, name, invalid), 'INVALID_ROLE_PART')
    fails(() => writeRoleFile(home, name, invalid, dummy), 'INVALID_ROLE_PART')
  }
  let called = false
  for (const invalid of [null, {}, { text: 'text' }, { ...dummy, expectedRevision: 1 }, { ...dummy, extra: true },
    { expectedRevision: dummy.expectedRevision, get text() { called = true } }]) {
    fails(() => writeRoleFile(home, name, project, invalid), 'INVALID_ROLE_REVISION')
  }
  assert.equal(called, false)
  assert.deepEqual(readdirSync(profile).sort(), ['MEMORY.md', 'SOUL.md'])
})

test('角色文件 · 严格按 UTF-8 字节限制文件，损坏和超限时保留原件', t => {
  const { home, settings, shared } = fixture(t)
  const max = 'a'.repeat(16384)
  assert.equal(createRole(home, name, max).text, max)
  const memory = '记忆🙂'.repeat(26214) + 'abcd'
  assert.equal(Buffer.byteLength(memory), 262144)
  const first = change(home, 'shared')
  const full = writeRoleFile(home, name, 'shared', { ...first, text: memory })
  assert.deepEqual(readRoleFile(home, name, 'shared'), full)
  fails(() => writeRoleFile(home, name, 'shared', { expectedRevision: full.revision, text: memory + '1' }), 'INVALID_ROLE_TEXT')
  fails(() => writeRoleFile(home, name, 'soul', change(home, 'soul', '')), 'INVALID_ROLE_TEXT')
  assert.equal(readFileSync(shared, 'utf8'), memory)
  for (const contents of [Buffer.from('private-marker\0'), Buffer.from([0xc0, 0xaf]), Buffer.from(memory + 'a')]) {
    writeFileSync(shared, contents)
    fails(() => readRoleFile(home, name, 'shared'), 'ROLE_FILE_INVALID')
    fails(() => writeRoleFile(home, name, 'shared', first), 'ROLE_FILE_INVALID')
    assert.ok(readFileSync(shared).equals(contents))
  }
  writeFileSync(settings, ' \r\n')
  fails(() => readRoleFile(home, name, 'soul'), 'ROLE_FILE_INVALID')
})

test('角色文件 · 拒绝父路径、角色和项目目录的软链接或联接，禁止读写硬链接', t => {
  const { home, dir, profile, shared } = fixture(t)
  const other = path.join(dir, 'private-marker')
  const outside = path.join(other, 'out.txt')
  mkdirSync(other)
  writeFileSync(outside, 'private-marker')
  const linkDir = file => symlinkSync(other, file, process.platform === 'win32' ? 'junction' : 'dir')
  const alias = path.join(dir, 'alias')
  linkDir(alias)
  fails(() => listRoles(path.join(alias, 'sets')), 'ROLE_FILE_UNSAFE')
  fails(() => createRole(path.join(alias, 'sets'), name, soul), 'ROLE_FILE_UNSAFE')
  createRole(home, name, soul)
  linkDir(path.join(home, 'alias'))
  fails(() => listRoles(home), 'ROLE_FILE_UNSAFE')
  fails(() => createRole(home, 'alias', soul), 'ROLE_FILE_UNSAFE')
  fails(() => readRoleFile(home, 'alias', 'shared'), 'ROLE_FILE_UNSAFE')
  linkDir(path.join(profile, 'projects'))
  fails(() => readRoleFile(home, name, project), 'ROLE_FILE_UNSAFE')
  fails(() => writeRoleFile(home, name, project, dummy), 'ROLE_FILE_UNSAFE')
  unlinkSync(shared)
  linkSync(outside, shared)
  fails(() => readRoleFile(home, name, 'shared'), 'ROLE_FILE_UNSAFE')
  fails(() => writeRoleFile(home, name, 'shared', dummy), 'ROLE_FILE_UNSAFE')
  assert.equal(readFileSync(outside, 'utf8'), 'private-marker')
  assert.deepEqual(readdirSync(other), ['out.txt'])
})

test('角色文件 · 锁文件和旁文件链接不能改变外部数据，也不会污染记忆', t => {
  const { dir, home, gate, shared } = fixture(t)
  createRole(home, name, soul)
  const first = change(home, 'shared')
  const external = path.join(dir, 'decoy')
  writeFileSync(external, 'private-marker')
  unlinkSync(gate)
  for (const suffix of ['', '-wal', '-journal', '-shm']) {
    linkSync(external, gate + suffix)
    fails(() => writeRoleFile(home, name, 'shared', first), 'ROLE_FILE_UNSAFE')
    assert.equal(readFileSync(shared, 'utf8'), '')
    assert.equal(readFileSync(external, 'utf8'), 'private-marker')
    unlinkSync(gate + suffix)
  }
  writeFileSync(gate, 'private-marker')
  fails(() => writeRoleFile(home, name, 'shared', first), 'ROLE_FILE_UNSAFE')
  assert.equal(readFileSync(gate, 'utf8'), 'private-marker')
  assert.equal(readFileSync(shared, 'utf8'), '')
})

test('角色文件 · 预写期间出现手工编辑时保留新内容并清理临时文件', t => {
  const { home, profile, shared } = fixture(t)
  createRole(home, name, soul)
  const first = change(home, 'shared')
  const native = realpathSync.native
  let triggered = false
  const watcher = t.mock.method(realpathSync, 'native', (file, ...args) => {
    if (file === shared && !triggered && readdirSync(profile).some(item => item.startsWith('.write-'))) {
      triggered = true
      writeFileSync(shared, '手工修改')
    }
    return native(file, ...args)
  })
  try { fails(() => writeRoleFile(home, name, 'shared', first), 'ROLE_REVISION_CONFLICT') }
  finally { watcher.mock.restore() }
  assert.equal(triggered, true)
  assert.equal(readFileSync(shared, 'utf8'), '手工修改')
  assert.deepEqual(readdirSync(profile).sort(), ['MEMORY.md', 'SOUL.md'])
  assert.equal(writeRoleFile(home, name, 'shared', change(home, 'shared')).text, note)
})

test('角色文件 · 读取期间替换为普通文件可安全重试，替换成硬链接仍拒绝', t => {
  const { home, dir, shared } = fixture(t)
  createRole(home, name, soul)
  const native = realpathSync.native
  const temp = path.join(dir, 'temp')
  const outside = path.join(dir, 'private-marker')
  writeFileSync(outside, 'private-marker')
  for (const link of [false, true]) {
    if (link) linkSync(outside, temp)
    else writeFileSync(temp, note)
    let triggered = false
    const watcher = t.mock.method(realpathSync, 'native', (file, ...args) => {
      if (file === shared && !triggered) {
        triggered = true
        renameSync(temp, shared)
      }
      return native(file, ...args)
    })
    try {
      if (link) fails(() => readRoleFile(home, name, 'shared'), 'ROLE_FILE_UNSAFE')
      else assert.equal(readRoleFile(home, name, 'shared').text, note)
      assert.equal(triggered, true)
    } finally { watcher.mock.restore() }
  }
})

function worker(dir, script, args) {
  const module = new URL('../src/role-store.mjs', import.meta.url)
  const main = 'import { createRole, writeRoleFile } from ' + JSON.stringify(module.href) + '\n' +
    'const args = JSON.parse(process.argv[1])\n' + script
  const env = { USERPROFILE: dir, HOME: dir, TMP: dir, TEMP: dir, TMPDIR: dir }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--permission',
      '--allow-fs-read=' + fileURLToPath(new URL('../src', import.meta.url)),
      '--allow-fs-read=' + dir, '--allow-fs-write=' + dir,
      '--input-type=module', '--eval', main, JSON.stringify(args)], {
      env, cwd: dir, timeout: 25000, windowsHide: true,
    })
    let stdout = '', stderr = ''
    p.stdout.on('data', chunk => { stdout += chunk })
    p.stderr.on('data', chunk => { stderr += chunk })
    p.once('error', reject)
    p.once('close', code => resolve({ stdout: stdout.trim(), stderr, code }))
  })
}

test('角色文件 · 多进程同时创建和交替修改只有一个成功者，失败方不覆盖', async t => {
  const { dir, home, profile, gate } = fixture(t)
  const script = [
    'const [home, name, value, expectedRevision] = args',
    'try {',
    '  if (expectedRevision) writeRoleFile(home, name, "shared", { text: value, expectedRevision })',
    '  else createRole(home, name, value)',
    '  console.log(value)',
    '} catch(e) { console.log(e.code) }',
  ].join('\n')
  let previous = null
  for (let round = 0; round < 3; round++) {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      worker(dir, script, [home, name, 'worker-' + round + '-' + i, previous])))
    for (const result of results) assert.equal(result.code, 0, result.stderr)
    const ok = results.filter(item => item.stdout.startsWith('worker-'))
    assert.equal(ok.length, 1, JSON.stringify(results))
    const conflict = previous ? 'ROLE_REVISION_CONFLICT' : 'ROLE_EXISTS'
    assert.equal(results.filter(item => item.stdout === conflict).length, 5, JSON.stringify(results))
    assert.equal(readRoleFile(home, name, previous ? 'shared' : 'soul').text, ok[0].stdout)
    previous = readRoleFile(home, name, 'shared').revision
    assert.deepEqual(readdirSync(profile).sort(), ['MEMORY.md', 'SOUL.md'])
    assert.deepEqual(readdirSync(home).sort(), ['.role.lock', name])
    assert.equal(lstatSync(gate).size, 0)
  }
})

test('角色文件 · 持锁进程提前退出后原文件仍在，下一进程可以继续写入', async t => {
  const { home, dir, gate, shared } = fixture(t)
  createRole(home, name, soul)
  const stop = await worker(dir, [
    "import { DatabaseSync } from 'node:sqlite'",
    'const db = new DatabaseSync(args[0])',
    "db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')",
    'process.exit(76)',
  ].join('\n'), [gate])
  assert.equal(stop.code, 76, stop.stderr)
  assert.equal(readFileSync(shared, 'utf8'), '')
  assert.equal(writeRoleFile(home, name, 'shared', change(home, 'shared')).text, note)
  assert.equal(lstatSync(gate).size, 0)
})
