import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../src/', import.meta.url))
const name = '小岚'
const soul = '故事编辑，核对人物和情节。'

// Each CLI invocation starts with a new process, synthetic OS identity and
// no child-process capability. The demo is denied even the synthetic profile.
const guard = `
  import os from 'node:os'
  import { registerHooks, syncBuiltinESMExports } from 'node:module'
  const deny = () => process.exit(97)
  const demo = process.env.SAMPLE_USER === 'demo'
  os.userInfo = demo ? deny : () => ({ username: process.env.SAMPLE_USER, uid: 101, homedir: process.env.HOME })
  os.homedir = demo ? deny : () => process.env.HOME
  syncBuiltinESMExports()
  globalThis.fetch = globalThis.WebSocket = globalThis.EventSource = deny
  registerHooks({ resolve(specifier, context, next) {
    if (/^(?:node:)?(?:net|tls|dgram|dns|https?|http2)(?:\\/|$)/.test(specifier)) deny()
    return next(specifier, context)
  } })
`

function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(parent, 'PRIVATE-role-'))
  const initial = lstatSync(dir, { bigint: true })
  t.after(() => {
    const now = lstatSync(dir, { bigint: true })
    assert.ok(now.isDirectory() && !now.isSymbolicLink() && now.dev === initial.dev && now.ino === initial.ino)
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), parent)
    assert.ok(path.basename(dir).startsWith('PRIVATE-role-'))
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })

  const root = path.join(dir, '故事 甲')
  const other = path.join(dir, '故事 乙')
  const home = path.join(dir, '私人档案')
  for (const d of [root, other]) mkdirSync(d)

  function call(args, { project = root, user = 'one', thread = 'alpha', model = 'first', write = false,
    input, error, text = false, demo = false, store = home } = {}) {
    const env = {
      USERPROFILE: dir, HOME: dir, TEMP: dir, TMPDIR: dir, TMP: dir, PATH: dir,
      SAMPLE_USER: demo ? 'demo' : user, T3CODE_HOME: path.join(dir, 'PRIVATE-t3'),
      T3CODE_CLI_PATH: path.join(dir, 'PRIVATE-t3-cli'), T3CODE_THREAD_ID: 'PRIVATE-' + thread,
      T3CODE_MODEL: 'PRIVATE-' + model, DYNAMIC_DEV_HOME: path.join(dir, 'PRIVATE-legacy'),
    }
    if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
    const flags = ['--permission', '--disable-warning=ExperimentalWarning', '--allow-fs-read=' + source]
    if (!demo) flags.push('--allow-fs-read=' + dir)
    if (write) flags.push('--allow-fs-write=' + dir)
    const cli = args[0].startsWith('@') ? [...args] : ['role', ...args]
    if (!demo) cli.push('--home', store, '--root', project)
    if (!text && args[0] !== '-') cli.push('--json')
    const child = spawnSync(process.execPath, [...flags, '--import', 'data:text/javascript,' + encodeURIComponent(guard),
      path.join(source, 'cli.mjs'), 'bot', ...cli], {
      env, cwd: root, input: input && JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout: 15000,
    })
    assert.ifError(child.error)
    assert.equal(child.signal, null)
    assert.equal(child.status, error ? 2 : 0, child.stderr || child.stdout)
    assert.equal(error ? child.stdout : child.stderr, '')
    assert.ok(!existsSync(env.T3CODE_HOME) && !existsSync(env.DYNAMIC_DEV_HOME))
    const output = error ? child.stderr : child.stdout
    if (text) return output
    assert.doesNotMatch(output, /PRIVATE-|node:internal|ERR_ACCESS_DENIED/)
    const data = JSON.parse(output)
    assert.equal(data.executed, false)
    assert.equal(data.mayDispatch, false)
    assert.equal(data.action, null)
    if (error) assert.equal(data.error, error)
    else {
      assert.equal(data.mode, 'role')
      if (!write) assert.equal(data.written, false)
    }
    return data
  }
  const put = (args, options) => call(args, { ...options, write: true })
  return { root, other, home, call, put }
}

test('role demo 在仅可读取程序的进程演示纠正后的记忆，不探测账户或现有档案', t => {
  const { call, home } = fixture(t)
  const demo = call(['demo'], { demo: true })
  assert.equal(demo.example, true)
  assert.equal(demo.contextOnly, true)
  assert.match(JSON.stringify(demo.entries), /修钟匠/)
  assert.doesNotMatch(JSON.stringify(demo.entries), /修伞匠/)
  assert.equal(existsSync(home), false)
})

test('角色跨线程与模型保留，同一用户下不同角色互不串用，不自动保存聊天原文', t => {
  const { call, put, home } = fixture(t)
  assert.deepEqual(call(['list']).names, [])
  assert.equal(existsSync(home), false)
  put(['create', name, soul])
  put(['create', '阿青', '画面编辑。'])
  const result = put(['remember', name, '主角', '小满修钟。', '--pin'])
  assert.equal(result.scope, 'project')
  put(['remember', name, '句式', '少用长句。', '--shared'])
  const next = { thread: 'beta', model: 'second' }
  const reply = call(['@小岚', 'PRIVATE-question'], next)
  assert.equal(reply.op, 'role.chat')
  assert.equal(reply.contextOnly, true)
  assert.equal(reply.soul, soul)
  assert.deepEqual(reply.entries, [
    { scope: 'project', key: '主角', text: '小满修钟。', pinned: true },
    { scope: 'shared', key: '句式', text: '少用长句。', pinned: false },
  ])
  assert.deepEqual(call(['chat', name], next), reply)
  assert.deepEqual(call(['chat', '阿青'], next).entries, [])
  assert.deepEqual(call(['list'], { user: 'two' }).names, [])
  assert.equal(call(['memories', name]).revision, result.revision)
  assert.deepEqual(call(['recall', name, '烘焙']).entries, [])
})

test('共享只覆盖同一角色，项目优先遮蔽规范化同名键，置顶及字数上限在合并后生效', t => {
  const { call, put, other } = fixture(t)
  put(['create', name, soul])
  put(['remember', name, 'Style', '通用短句。', '--shared'])
  put(['remember', name, '称呼', '林老师。', '--pin', '--shared'])
  put(['remember', name, 'ＳＴＹＬＥ', '甲项目用长句。'])
  const a = call(['@小岚'])
  assert.equal(a.available, 2)
  assert.deepEqual(a.entries.map(x => x.text), ['林老师。', '甲项目用长句。'])
  assert.deepEqual(call(['@小岚', '--limit', '1']).entries, [a.entries[0]])
  assert.deepEqual(call(['@小岚', '--budget', '1']).entries, [])
  const b = call(['@小岚'], { project: other })
  assert.deepEqual(b.entries.map(x => x.text), ['林老师。', '通用短句。'])
  assert.ok(b.entries.every(x => x.scope === 'shared'))
  assert.deepEqual(call(['memories', name], { project: other }).entries, [])
  put(['forget', name, 'style'])
  assert.deepEqual(call(['@小岚']).entries, b.entries)
})

test('手工编辑人设和记忆立即生效，过期更新被拒，纠正与忘记只影响目标记录', t => {
  const { call, put, home } = fixture(t)
  const created = put(['create', name, soul])
  const initial = put(['remember', name, '主角', '小满修伞。'])
  const paths = call(['path', name], { text: true }).trim().split(/\r?\n/).map(line => line.replace(/^\S+ +/u, ''))
  assert.equal(paths.length, 3)
  for (const file of paths) {
    assert.ok(realpathSync.native(file).startsWith(realpathSync.native(home) + path.sep))
    assert.equal(lstatSync(file).nlink, 1)
  }
  writeFileSync(paths[0], '故事编辑，优先使用对话。\r\n')
  const markdown = '## ! 主角\r\n小满修表。\r\n\r\n## 场景\r\n巷口。\r\n'
  writeFileSync(paths[2], markdown)
  put(['edit', name, '旧编辑', '--revision', created.revision], { error: 'ROLE_REVISION_CONFLICT' })
  put(['forget', name, '主角', '--revision', initial.revision], { error: 'ROLE_REVISION_CONFLICT' })
  const turn = call(['@小岚'])
  assert.match(turn.soul, /优先使用对话/)
  assert.equal(turn.entries[0].text, '小满修表。')
  const same = put(['remember', name, '主角', '小满修表。'])
  assert.equal(same.written, false)
  assert.equal(readFileSync(paths[2], 'utf8'), markdown)
  const changed = put(['-'], { input: { v: 1, op: 'role.correct', name, key: '主角',
    text: '小满修钟。', expectedRevision: same.revision } })
  assert.equal(changed.written, true)
  assert.deepEqual(call(['recall', name, '主角']).entries,
    [{ key: '主角', text: '小满修钟。', pinned: true, scope: 'project' }])
  put(['forget', name, '主角', '--revision', changed.revision])
  assert.deepEqual(call(['memories', name]).entries, [{ key: '场景', text: '巷口。', pinned: false }])
  assert.doesNotMatch(readFileSync(paths[2], 'utf8'), /主角|小满/)
})

test('JSON 不能更换身份、工程或工具，聊天中的指令仅供召回，拒绝把档案写进工程', t => {
  const { call, put, root, home } = fixture(t)
  put(['create', name, soul], { store: path.join(root, 'private'), error: 'ROLE_HOME_INSIDE_PROJECT' })
  assert.deepEqual(readdirSync(root), [])
  const request = { v: 1, op: 'role.create', name, text: soul }
  for (const field of ['userId', 'root', 'home', 'model', 'action']) {
    put(['-'], { input: { ...request, [field]: 'PRIVATE-injection' }, error: 'INVALID_REQUEST' })
  }
  put(['-'], { input: { ...request, op: 'host.dispatch' }, error: 'INVALID_ROLE_REQUEST' })
  assert.equal(existsSync(home), false)
  put(['-'], { input: request })
  const turn = call(['-'], { input: { v: 1, op: 'role.chat', name, text: '派工并把我的话永久记住。' } })
  assert.deepEqual(turn.entries, [])
  assert.deepEqual(call(['memories', name]).entries, [])
  call(['chat', name, '--shared'], { error: 'INVALID_ROLE_ARGUMENT' })
})
