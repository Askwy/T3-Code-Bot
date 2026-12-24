import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { applyPreferences, withHostPreferences } from '../src/preferences.mjs'
import { preview } from '../src/preview.mjs'
import { validatePreferenceRule } from '../src/preference-store.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const cli = path.join(project, 'src/bot.mjs')
const select = (instanceId, model, options = {}) => ({ instanceId, model, options })
function sample() {
  const r = JSON.parse(readFileSync(path.join(project, 'examples/demo.json'), 'utf8'))
  delete r.prompt
  delete r.policies
  return r
}

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const dir = mkdtempSync(path.join(base, 'bot-choice-'))
  const original = lstatSync(dir, { bigint: true })
  t.after(() => {
    assert.equal(realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), base)
    const check = lstatSync(dir, { bigint: true })
    assert.ok(check.isDirectory() && check.dev === original.dev && check.ino === original.ino)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  })
  const prefs = path.join(dir, '个人设置')
  const root = path.join(dir, '项目 A')
  const other = path.join(dir, '项目 B')
  for (const name of [prefs, root, other]) mkdirSync(name)
  const demo = ['--from', 'demo', '--prefs', prefs]
  const env = { TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir, PATH: dir,
    DYNAMIC_DEV_HOME: path.join(dir, 'not-used'), T3CODE_HOME: path.join(dir, 'not-used') }
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
  function call(args, { input, thread, error, text, cwd = root, write = false } = {}) {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--permission',
      '--allow-fs-read=' + path.join(project, 'src'), '--allow-fs-read=' + path.join(project, 'examples'),
      '--allow-fs-read=' + dir, ...(write ? ['--allow-fs-write=' + prefs] : []),
      cli, ...args, ...(text ? [] : ['--json'])], {
      cwd, windowsHide: true, timeout: 12000, encoding: 'utf8', input: JSON.stringify(input),
      env: { ...env, ...(thread ? { T3CODE_THREAD_ID: thread } : {}) },
    })
    assert.ifError(result.error)
    assert.equal(result.status, error ? 2 : 0, result.stderr || result.stdout)
    assert.equal(error ? result.stdout : result.stderr, '')
    const output = error ? result.stderr : result.stdout
    assert.ok(!output.includes(dir) && !output.includes('PRIVATE-MARKER'))
    if (text) return output
    const data = JSON.parse(output)
    if (error) assert.equal(data.error, error, result.stderr)
    if (!error || args[0] === 'use') {
      assert.equal(data.executed, false)
      if (args[0] === 'use') {
        assert.equal(data.mayDispatch, false)
        assert.equal(data.action, null)
      }
    }
    return data
  }
  return { call, demo, prefs, root, other }
}

test('嵌入式宿主不可从不匹配的环境线程读取偏好', t => {
  const { root, prefs } = fixture(t)
  const old = process.env.T3CODE_THREAD_ID
  try {
    process.env.T3CODE_THREAD_ID = 'foreign-thread'
    assert.throws(() => withHostPreferences({ environmentId: 'demo' },
      { root, preferenceHome: prefs, owner: 'test-lead' }, 'review'), { code: 'PREFERENCE_THREAD_MISMATCH' })
  } finally {
    if (old === undefined) delete process.env.T3CODE_THREAD_ID
    else process.env.T3CODE_THREAD_ID = old
  }
})

test('use · 临时选择和按角色看候选都只读，中文名称与带类型参数正常', t => {
  const { call, demo, prefs } = fixture(t)
  const view = call(['use', '审查', 'kite/glide-1', '--option', 'brief=false', ...demo])
  assert.equal(view.written, false)
  assert.equal(view.scope, 'request')
  assert.deepEqual(view.preview.roles.review.selected, select('kite', 'glide-1', { brief: false }))
  assert.deepEqual(view.preview.roles.lead.selected, sample().currentThread)
  assert.deepEqual(view.preview.roles.implement.selected, sample().projectDefault)
  assert.match(call(['use', '编码', ...demo], { text: true }), /候选.*iris-b\/audit-1/u)
  assert.deepEqual(readdirSync(prefs), [])
})

test('use · 仅改变所指角色，同范围快照优先，一次覆盖不改持久设置和预算', t => {
  const { call, demo, prefs } = fixture(t)
  const saved = call(['use', 'review', 'iris-a/audit-1', '--option', 'effort=low', ...demo, '--save'], { write: true })
  assert.equal(saved.written, true)
  assert.equal(saved.revisions.project, 1)
  assert.deepEqual(readdirSync(prefs), ['bot-preferences.sqlite'])
  const shown = call(['preview', '-', '--prefs', prefs], { input: sample() })
  assert.deepEqual(shown.roles.review.selected, select('iris-a', 'audit-1', { effort: 'low' }))
  assert.equal(shown.roles.review.scope, 'project')
  const input = { ...sample(), policies: { project: { roles: { review: { source: 'currentThread' } },
    limits: { maxConcurrentChildren: 1 } } }, prompt: '本次审查用 @review-choice，编码用我选的模型' }
  const trial = call(['use', 'review', 'kite/glide-1', '--prefs', prefs], { input })
  assert.deepEqual(trial.before.selected, input.aliases['review-choice'])
  assert.equal(trial.preview.roles.review.selected.instanceId, 'kite')
  assert.deepEqual(trial.preview.roles.implement.selected, input.selected)
  assert.equal(trial.preview.limits.maxConcurrentChildren, 1)
  delete input.prompt
  const explicit = call(['use', 'review', 'kite/glide-1', '--scope', 'project', '--prefs', prefs], { input })
  assert.equal(explicit.shadowed, true)
  assert.equal(explicit.preview.roles.review.origin, 'currentThread')
  assert.equal(call(['use', ...demo]).preview.roles.review.selected.instanceId, 'iris-a')
  assert.equal(call(['use', '--from', 'demo']).preview.roles.review.scope, 'default')
})

test('use · 先按全局、项目再到线程选型，重启可用，清除后恢复上一层', t => {
  const { call, demo, other, prefs } = fixture(t)
  const change = (scope, target, thread, extras = {}) => call(
    ['use', 'review', target, ...demo, '--scope', scope, '--save'], { write: true, thread, ...extras })
  change('global', 'iris-a/audit-1')
  change('project', '@review-choice')
  change('thread', 'kite/glide-1', 'work-1')
  const view = (thread, cwd) => call(['use', ...demo], { thread, cwd }).preview.roles.review
  assert.equal(view('work-1').selected.instanceId, 'kite')
  assert.equal(view('work-2').selected.instanceId, 'iris-b')
  assert.equal(view('work-1', other).selected.instanceId, 'iris-a')
  change('thread', 'reset', 'work-1')
  assert.equal(view('work-1').scope, 'project')
  change('project', 'reset')
  assert.equal(view().scope, 'global')
  change('global', 'reset')
  assert.equal(view().scope, 'default')
  change('thread', 'current', null, { error: 'PREFERENCE_THREAD_REQUIRED' })
  const otherEnvironment = { ...sample(), environmentId: 'different' }
  assert.deepEqual(call(['use', '--prefs', prefs], { input: otherEnvironment }).revisions,
    { global: 0, project: 0, thread: 0 })
})

test('use · 旧版本、重试、缺目录、无环境和不安全位置均不会错误覆盖', t => {
  const { call, demo, prefs, root } = fixture(t)
  const save = ['use', 'lead', 'current', ...demo, '--save']
  const first = call([...save, '--revision', '0'], { write: true })
  assert.equal(first.written, true)
  assert.equal(call(save).written, false)
  call([...save, '--revision', '0'], { write: true, error: 'PREFERENCE_REVISION_CONFLICT' })
  const input = sample()
  delete input.environmentId
  call(['use', '--prefs', prefs], { input, error: 'PREFERENCE_ENVIRONMENT_REQUIRED' })
  call(['use', 'demo', '--prefs', root], { error: 'PREFERENCE_HOME_UNSAFE' })
  for (const args of [
    ['lead', 'default', '--save'], ['review', 'reset'], ['review', 'current', ...demo, '--scope', 'request', '--save'],
    ['review', 'current', '--option', 'a=b'], ['review', '--instance', 'studio'], ['review', 'x', '--save', '--save'],
    ['review', 'x', '--option', 'effort=high', '--option', 'effort=low'],
  ]) call(['use', ...args], { error: 'INVALID_ARGUMENT' })
  assert.deepEqual(call(['use', ...demo]).revisions, first.revisions)
})

test('use · 目标被禁止、目录不完整、摘要授权、错误参数或预算耗尽时不保存', t => {
  const { call, prefs } = fixture(t)
  const request = (target, input, error, ...extra) =>
    call(['use', 'review', target, '--save', '--prefs', prefs, ...extra], { write: true, input, error })
  request('paused/shore-1', sample(), 'INSTANCE_DISABLED')
  request('partial/unknown', sample(), 'CATALOG_TRUNCATED')
  request('kite/glide-1', { ...sample(), allowedInstances: ['studio'] }, 'INSTANCE_NOT_ALLOWED')
  request('kite/glide-1', { ...sample(), access: { kite: 'summary' } }, 'ISOLATION_REQUIRED')
  request('iris-a/audit-1', sample(), 'OPTION_VALUE_UNSUPPORTED', '--option', 'effort=high')
  request('kite/glide-1', { ...sample(), policies: { global: { roles: {}, limits: { maxReviewRounds: 0 } } } }, 'LIMIT_REACHED')
  assert.deepEqual(readdirSync(prefs), [])
})

test('use · 不能用已保存的角色填补手动模式缺项或取消原始限制', () => {
  const saved = { project: { roles: { implement: { source: 'currentThread' }, review: select('kite', 'glide-1') } } }
  const request = { ...sample(), policies: { project: { mode: 'manual', roles: { lead: { source: 'currentThread' } } } } }
  assert.throws(() => applyPreferences(request, saved), /手动模式/)
  request.policies.project.mode = 'hybrid'
  request.access = { kite: 'none' }
  const result = preview(applyPreferences(request, saved))
  assert.equal(result.roles.review.code, 'INSTANCE_NOT_ALLOWED')
  assert.equal(result.roles.review.selected, null)
  assert.equal(request.policies.project.roles.review, undefined)
})

test('use · 歧义组合须分开指定，显示时保留实例和模型边界', t => {
  const { call } = fixture(t)
  const input = sample()
  const [a, b] = input.capabilities.providers.slice(1, 3)
  a.providerInstanceId = 'group'
  a.models[0].id = 'vendor/model'
  b.providerInstanceId = 'group/vendor'
  b.models[0].id = 'model'
  input.projectDefault = select('group', 'vendor/model')
  call(['use', 'review', 'group/vendor/model'], { input, error: 'INVALID_SELECTION' })
  const output = call(['use', 'review', '--instance', 'group/vendor', '--model', 'model'], { input, text: true })
  assert.match(output, /实例 group · 模型 vendor\/model/u)
  assert.match(output, /实例 group\/vendor · 模型 model/u)
})

test('use · T3 快照允许显式绑定，主控偏好只提示生效时机，不改线程', t => {
  const { call, prefs } = fixture(t)
  const input = JSON.parse(readFileSync(path.join(project, 'examples/host-fixture.json'), 'utf8')).snapshot
  delete input.prompt
  const data = call(['use', 'lead', 'selected', '--t3', '--prefs', prefs, '--save'], { input, write: true })
  assert.equal(data.preview.roles.lead.code, 'LEAD_AFTER_IDLE')
  assert.deepEqual(data.before.selected, input.thread.modelSelection)
  assert.equal(call(['preview', '-', '--t3', '--prefs', prefs], { input }).roles.lead.code, 'LEAD_AFTER_IDLE')
  assert.equal(call(['preview', '-', '--t3'], { input }).roles.lead.code, 'LEAD_CURRENT')
})

test('当前、默认和候选参数不能回显凭据或冒充权限，文本和 JSON 均隐藏输入', t => {
  const { call } = fixture(t)
  for (const key of ['api_key', 'access_token_value', 'apiKeyValue', 'clientSecretValue', 'allowSwitch',
    'authorizationHeader', 'pwd', 'sessionId', 'userToken', '权限']) {
    const input = sample()
    input.capabilities.providers[0].models[0].options.push({ id: key, values: ['PRIVATE-MARKER'] })
    input.currentThread.options[key] = 'PRIVATE-MARKER'
    assert.throws(() => preview(input), { code: 'INVALID_SELECTION' })
    assert.throws(() => validatePreferenceRule(input.currentThread), { code: 'INVALID_PREFERENCE' })
  }
  for (const field of ['currentThread', 'selected', 'projectDefault']) {
    const input = sample()
    input[field].options.api_key = 'PRIVATE-MARKER'
    call(['use', 'review', 'current'], { input, error: 'INVALID_SELECTION' })
    call(['use', 'review', 'kite/glide-1'], { input, text: true, error: 'INVALID_SELECTION' })
    call(['preview', '-'], { input, error: 'INVALID_SELECTION' })
  }
  const model = select('cloud', 'vendor/name', { max_tokens: '8192' })
  assert.equal(validatePreferenceRule(model), model)
})
