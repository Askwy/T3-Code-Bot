import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { fingerprint } from '../src/task-store.mjs'
import { encodeMemories } from '../src/role-memory.mjs'
import { openArchive } from '../src/archive.mjs'
import { runBoundRole } from '../src/archive-cli.mjs'
import { changeKnowledge, knowledgeView, portableNotes, recallPlan } from '../src/knowledge.mjs'

const roles = [
  { id: 'lan', name: '小岚', avatar: 'lan', job: '设计', soul: '设计师的私人设定' },
  { id: 'ze', name: '阿泽', avatar: 'ze', job: '开发', soul: '开发者' },
  { id: 'chen', name: '北辰', avatar: 'chen', job: '测试', soul: '测试员' },
]
const seed = { roles, notes: {} }
const key = '字幕顺序'
const decision = { kind: 'decision', source: '播放器验收', recipients: ['ze'] }
const project = { op: 'remember', key, text: '中文固定在上', meta: decision, confirmRecipients: true }
const share = { op: 'remember', key, text: '原文优先', meta: { kind: 'preference', source: '用户偏好' }, confirmShared: true }
const address = (change, id = 'lan', scope = 'project') => ({ kind: 'knowledge', id, scope, change })
const view = db => db.run({ op: 'read' })
const revision = db => db.run({ op: 'check' }).revision
const prepare = (db, edit) => ({ op: 'apply', operationId: randomUUID(), expectedRevision: revision(db), edit })
const apply = (db, change, id, scope) => db.run(prepare(db, address(change, id, scope)))
const merge = (db, data, op = randomUUID(), choices = {}) => db.run({
  op: 'merge', operationId: op, expectedRevision: revision(db), data, choices,
})
const terms = (v, id = 'lan', options) => recallPlan(v.notes[id], key, options).hits.map(hit => hit.note.text)

async function setup(t) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent, 'bot-knowledge-'))
  const before = lstatSync(base, { bigint: true })
  const home = path.join(base, 'archive')
  const player = { environmentId: 'demo', projectId: 'project-a', home, root: path.join(base, 'a', '播放器') }
  const other = { ...player, projectId: 'project-b', root: path.join(base, 'b', '播放器') }
  const stores = new Set()
  const open = async (scope = player) => {
    const store = await openArchive(scope)
    stores.add(store)
    return store
  }
  const close = store => { store.close(); stores.delete(store) }
  t.after(() => {
    for (const store of stores) store.close()
    const info = lstatSync(base, { bigint: true })
    assert.equal(realpathSync.native(base), base)
    assert.equal(path.dirname(base), parent)
    assert.ok(info.isDirectory() && !info.isSymbolicLink() && info.dev === before.dev && info.ino === before.ino)
    rmSync(base, { recursive: true, maxRetries: 4 })
  })
  mkdirSync(player.root, { recursive: true })
  mkdirSync(other.root, { recursive: true })
  const a = await open()
  merge(a, seed)
  const b = await open(other)
  const dir = path.join(home, 'archives', readdirSync(path.join(home, 'archives'))[0])
  const file = path.join(dir, 'roles.sqlite')
  const guard = path.join(dir, 'erasures.sqlite')
  const role = (op, name, payload = {}, scope = player) =>
    runBoundRole({ v: 1, op: 'role.' + op, name, ...payload },
      { environment: scope.environmentId, project: scope.projectId, home, root: scope.root })
  return { a, b, open, close, player, other, role, dir, file, guard, base }
}

test('K01 · 仅本次显式覆盖同名长期值，重建召回视图没有候选或查询副本', async t => {
  const { a, open, close } = await setup(t)
  const saved = apply(a, project)
  const once = { key, text: '仅供这一次测试', pinned: false, scope: 'project' }
  assert.deepEqual(terms(saved, 'lan', { once }), [once.text])
  assert.deepEqual(terms(saved, 'ze'), [project.text])
  assert.deepEqual(terms(saved), [project.text])
  assert.equal(revision(a), saved.revision)
  close(a)
  const reopened = view(await open())
  assert.deepEqual(terms(reopened), [project.text])
  assert.ok(!JSON.stringify(reopened).includes(once.text))
})

test('K02 · 重新使用和继续屏蔽须明确选择，屏蔽只在本项目、本角色生效', async t => {
  const { a, b, open, close, role } = await setup(t)
  apply(a, share, 'lan', 'shared')
  apply(a, project)
  const remove = { op: 'forget', key }
  assert.deepEqual(terms(view(a)), [project.text])
  assert.throws(() => apply(a, remove), /屏蔽/)
  await assert.rejects(role('forget', '小岚', { key, expectedRevision: revision(a) }), /核对/)
  await role('forget', '小岚', { key, permanent: true, maskShared: true, expectedRevision: revision(a) })
  assert.deepEqual(terms(view(a)), [])
  assert.deepEqual(terms(view(b)), [share.text])
  assert.deepEqual(terms(view(a), 'ze'), [])
  close(a)
  const fresh = await open()
  assert.equal(view(fresh).notes.lan[0].masked, true)
  assert.deepEqual((await role('chat', '小岚', { text: key })).entries, [])
  assert.deepEqual(terms(apply(fresh, { op: 'unmask', key }, 'lan', 'shared')), [share.text])
  apply(fresh, project)
  assert.deepEqual(terms(apply(fresh, { ...remove, maskShared: false })), [share.text])
})

test('K03 · 更正保留确认人、理由和生效时间，角色上下文不含历史，撤销后原接收人无副本', async t => {
  const { a, role, open, close } = await setup(t)
  apply(a, project)
  const newer = { ...project, op: 'correct', reason: '通过日语播放验收', text: '跟随用户选择的主语言' }
  const updated = apply(a, newer)
  const meta = updated.notes.lan[0].meta
  assert.equal(meta.confirmedBy, '本机用户')
  assert.deepEqual(meta.history, [{ text: project.text, reason: newer.reason, endedAt: meta.confirmedAt }])
  assert.deepEqual(terms(updated, 'ze'), [newer.text])
  close(a)
  const again = await open()
  assert.deepEqual(terms(view(again)), [newer.text])
  for (const name of ['小岚', '阿泽']) {
    const reply = await role('chat', name, { text: key })
    assert.deepEqual(reply.entries.map(n => n.text), [newer.text])
    assert.ok(!JSON.stringify(reply).includes(project.text))
    assert.equal(reply.explanations[0].source, decision.source)
    assert.ok(reply.explanations[0].reason)
    assert.equal(reply.mayDispatch, false)
  }
  assert.ok(!JSON.stringify(view(again).notes.ze).includes(newer.reason))
  await role('correct', '小岚', { key, text: '已改用项目参数', expectedRevision: revision(again) })
  assert.deepEqual(view(again).notes.ze, [])
  assert.deepEqual((await role('chat', '阿泽', { text: key })).entries, [])
  assert.equal(view(again).notes.lan[0].meta.history.length, 2)
})

test('K03 · 两份同名项目规则无法自动裁决，明确选择只影响本次，过期先于置顶和排名', async t => {
  const { a, role } = await setup(t)
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  apply(a, { ...project, pinned: true, meta: { ...decision, expiresAt } })
  const conflict = apply(a, { ...project, text: '另一套规范' }, 'chen')
  const plan = recallPlan(conflict.notes.ze, key)
  assert.equal(plan.conflicts.length, 1)
  assert.equal(plan.hits.length, 0)
  assert.deepEqual(terms(conflict, 'ze', { choices: { [key]: 'lan' } }), [project.text])
  assert.deepEqual(terms(conflict, 'ze', { choices: { [key]: 'chen' } }), ['另一套规范'])
  assert.deepEqual(terms(conflict, 'ze', { choices: { [key]: 'not-granted' } }), [])
  assert.deepEqual(terms(conflict, 'ze', { now: Date.parse(expiresAt) }), ['另一套规范'])
  const reply = await role('chat', '阿泽', { text: key })
  assert.deepEqual(reply.entries, [])
  assert.deepEqual(reply.conflicts, [key])
  assert.equal(reply.omitted, 0)
})

test('K04 · 清除正文、旧决定、受管备份和 SQL 空闲页，重开、重放、旧档恢复或导入都不能复活', async t => {
  const { a, b, file, dir, close, open } = await setup(t)
  const create = prepare(a, address(project))
  a.run(create)
  const newer = { ...project, op: 'correct', text: '跟随用户选择的主语言', reason: '旧句失效依据' }
  const changed = apply(a, newer)
  const legacy = { ...changed, notes: portableNotes(changed.notes) }
  merge(a, seed, 'before-erase')
  assert.equal(a.backup('before-erase').notes.lan[0].text, newer.text)
  assert.deepEqual(a.backup('before-erase').notes.ze, [])
  apply(b, { ...project, text: '第二个项目规则' })
  merge(b, seed, 'other-project')
  const forgotten = apply(a, { op: 'forget', key })
  assert.deepEqual(forgotten.notes.ze, [])
  assert.deepEqual(a.backup('before-erase').notes.lan, [])
  assert.equal(b.backup('other-project').notes.lan[0].text, '第二个项目规则')
  close(a); close(b)
  for (const name of readdirSync(dir)) {
    const bytes = readFileSync(path.join(dir, name))
    for (const text of [project.text, newer.text, newer.reason]) assert.equal(bytes.includes(Buffer.from(text)), false, name)
  }
  assert.ok(lstatSync(file).isFile())
  const again = await open()
  const replay = again.run(create)
  assert.equal(replay.replay, true)
  assert.deepEqual(terms(replay), [])
  assert.deepEqual(view(again).notes.lan, [])
  const plan = again.run({ op: 'preview', data: legacy })
  assert.deepEqual(plan.conflicts.map(c => c.kind), ['erased'])
  assert.ok(!JSON.stringify(plan).includes(newer.text))
  assert.throws(() => merge(again, legacy))
  assert.throws(() => merge(again, legacy, 'reject', { [plan.conflicts[0].index]: 'incoming' }))
  assert.deepEqual(terms(merge(again, legacy, 'keep', { [plan.conflicts[0].index]: 'keep' })), [])
  assert.throws(() => again.run(prepare(again, { kind: 'import', id: 'lan', scope: 'project',
    markdown: '## ' + key + '\n' + project.text })), /遗忘/)
})

test('K04 · 跨项目永久遗忘也清理其他项目受管备份，旧主数据库单独回滚时拒绝打开正文', async t => {
  const { a, b, file, base, open, close } = await setup(t)
  apply(a, share, 'lan', 'shared')
  merge(a, seed, 'snapshot-a')
  merge(b, seed, 'snapshot-b')
  const offline = path.join(base, 'offline-copy')
  copyFileSync(file, offline)
  apply(a, { op: 'forget', key }, 'lan', 'shared')
  assert.deepEqual(a.backup('snapshot-a').notes.lan, [])
  assert.deepEqual(b.backup('snapshot-b').notes.lan, [])
  close(a); close(b)
  copyFileSync(offline, file)
  const restored = await open()
  for (const action of [() => view(restored), () => restored.backups(), () => restored.backup('snapshot-a')]) {
    assert.throws(action, /遗忘记录不一致/)
  }
})

test('K04 · 遗忘记录及其临时日志拒绝硬链接，保留无关文件', async t => {
  const { a, b, base, guard, close, open } = await setup(t)
  apply(a, project)
  close(a); close(b)
  const sentinel = path.join(base, 'do-not-write')
  writeFileSync(sentinel, 'preserve', { flag: 'wx' })
  linkSync(sentinel, guard + '-journal')
  await assert.rejects(open(), { code: 'TASK_HOME_UNSAFE' })
  assert.equal(readFileSync(sentinel, 'utf8'), 'preserve')
})

test('K05 · 显式授权不带出人设、私人偏好、跨项目资料、同名目录或其他接收人名单', async t => {
  const { a, b, player, other, role, open } = await setup(t)
  apply(a, share, 'lan', 'shared')
  apply(a, { op: 'remember', key: '私人偏好', text: '只喝柠檬水', pinned: true,
    meta: { kind: 'preference', source: '私人录入' } })
  const granted = apply(a, { ...project, meta: { ...decision, recipients: ['ze', 'chen'] } })
  assert.deepEqual(terms(granted, 'ze'), [project.text])
  assert.equal(granted.notes.ze[0].receivedFrom, 'lan')
  assert.deepEqual(view(b).notes.ze, [])
  const answer = await role('chat', '阿泽', { text: key })
  for (const secret of [share.text, roles[0].soul, '柠檬水', 'chen', '北辰']) {
    assert.ok(!JSON.stringify([answer, granted.notes.ze]).includes(secret))
  }
  assert.deepEqual((await role('recall', '阿泽', { text: key }, other)).entries, [])
  await assert.rejects(async () => view(await open({ ...player, root: other.root })), /目录/)
  const portable = portableNotes(granted.notes)
  assert.equal(portable.lan[1].meta.recipients, undefined)
  assert.deepEqual(portable.ze, [])
  const separate = await open({ ...player, environmentId: 'other' })
  assert.deepEqual(merge(separate, { roles, notes: portable }).notes.ze, [])
  assert.throws(() => merge(separate, { roles, notes: { lan: [granted.notes.lan[1]] } }))
})

test('K05 · 伪造共享、过期、人设/进度、未复核经验和额外命令字段整笔拒绝，不回显', async t => {
  const { a } = await setup(t)
  const initial = revision(a)
  for (const [scope, change] of [
    ['shared', { ...share, confirmShared: false }], ['shared', { ...project, confirmShared: true }],
    ['project', { ...project, confirmRecipients: false }], ['project', { ...project, confirmShared: true }],
    ['project', { ...project, action: 'do-something' }],
    ...[{ kind: 'profile' }, { kind: 'progress' }, { kind: 'preference' }, { kind: 'experience' },
      { kind: 'knowledge' }, { recipients: ['not-found'] }, { recipients: ['ze', 'ze'] },
      { recipients: ['lan'] }, { recipients: ['__proto__'] }, { approved: true },
      { expiresAt: '2025-01-01T00:00:00.000Z' }, { confirmedBy: 'PRIVATE-name' }, { history: [] },
      { source: 'D:\\PRIVATE-test' }, { source: '../PRIVATE-manual.txt' }, { version: 'token=PRIVATE-value' },
    ].map(extra => ['project', { ...project, meta: { ...decision, ...extra } }]),
  ]) {
    assert.throws(() => apply(a, change, 'lan', scope), e => !e.message.includes('PRIVATE'))
    assert.equal(revision(a), initial)
  }
  const info = { ...decision, kind: 'knowledge', source: 'src/player.tsx', version: 'v2.0' }
  assert.deepEqual(terms(apply(a, { ...project, meta: info }), 'ze'), [project.text])
  const lesson = { ...decision, kind: 'experience', reviewed: true }
  assert.deepEqual(terms(apply(a, { ...project, op: 'correct', meta: lesson }), 'ze'), [project.text])
  const old = { roles, shared: { lan: '## 字幕顺序\n同角色共享' }, projects: {} }
  assert.deepEqual(knowledgeView(old, 'a').ze, [])
  assert.equal(knowledgeView(old, 'b').lan[0].text, '同角色共享')
})

test('升级后旧连接无法再写原表，已确认授权只适用于核对过的正文', async t => {
  const { a, file } = await setup(t)
  const legacy = new DatabaseSync(file)
  try {
    const oldRead = legacy.prepare('SELECT body FROM archive WHERE id=1')
    const oldSave = legacy.prepare('UPDATE archive SET body=? WHERE id=1')
    const snapshot = oldRead.get().body
    apply(a, project)
    assert.throws(() => oldSave.run(snapshot), /no such table/)
    assert.throws(() => oldRead.get(), /no such table/)
    assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 2)
    // Simulate a copied or stale document whose body no longer corresponds
    // to the authorization, even if its old metadata is still present.
    const current = JSON.parse(legacy.prepare('SELECT body FROM archive_v2 WHERE id=1').get().body)
    current.projects[a.scope].lan = '## 字幕顺序\n仅小岚可读的私人更正\n'
    legacy.prepare('UPDATE archive_v2 SET body=? WHERE id=1').run(JSON.stringify(current))
    assert.deepEqual(view(a).notes.ze, [])
    assert.equal(view(a).notes.lan[0].meta.recipients, undefined)
  } finally { legacy.close() }
})

test('目标人设替换和新增角色前备份的确保留原人设及原角色集合', async t => {
  const { a } = await setup(t)
  const before = view(a)
  const data = { roles: [{ ...roles[0], soul: '新设定' }, { ...roles[1], id: 'xiao', name: '新角色' }], notes: {} }
  const plan = a.run({ op: 'preview', data })
  const after = merge(a, data, 'before-replace', { [plan.conflicts[0].index]: 'incoming' })
  assert.equal(after.roles.length, before.roles.length + 1)
  assert.equal(after.roles[0].soul, '新设定')
  assert.deepEqual(a.backup('before-replace'), JSON.parse(JSON.stringify(before)))
})

test('同一共享正文从其他项目先迁入时，仍保留第二个项目独立的屏蔽', async t => {
  const { a, b } = await setup(t)
  const shared = { key, scope: 'shared', text: share.text, pinned: false }
  merge(b, { roles, notes: { lan: [shared] } })
  merge(a, { roles, notes: { lan: [{ ...shared, masked: true }] } })
  assert.deepEqual(terms(view(a)), [])
  assert.deepEqual(terms(view(b)), [share.text])
})

test('采纳迁入项保留生效信息、历史和过期状态，同文不同有效期不能自动视为相同', async t => {
  const { a } = await setup(t)
  const old = { key, scope: 'project', text: '旧资料', pinned: false }
  merge(a, { roles, notes: { lan: [old] } })
  const meta = { kind: 'decision', source: '到期的方案', version: 'v1', confirmedBy: '本机用户',
    confirmedAt: '2024-01-01T00:00:00.000Z', expiresAt: '2024-02-01T00:00:00.000Z',
    history: [{ text: '上一版', endedAt: '2024-01-01T00:00:00.000Z', reason: '上次更正' }] }
  const restore = note => {
    const data = { roles, notes: { lan: [note] } }
    const { conflicts } = a.run({ op: 'preview', data })
    assert.equal(conflicts.length, 1)
    assert.equal(conflicts[0].after.meta.expiresAt, note.meta.expiresAt)
    return merge(a, data, randomUUID(), { [conflicts[0].index]: 'incoming' })
  }
  const expired = restore({ ...old, text: '已到期的规则', meta })
  assert.deepEqual(terms(expired), [])
  assert.equal(expired.notes.lan[0].meta.version, 'v1')
  assert.ok(expired.notes.lan[0].meta.history.some(row => row.text === '上一版'))
  const changed = restore({ ...old, text: '已到期的规则', meta: { ...meta, expiresAt: '2024-03-01T00:00:00.000Z' } })
  assert.deepEqual(terms(changed), [])
})

test('共享写入先检查其他项目的接收容量，拒绝整次超额写入后仍能读取及撤回', async t => {
  const { a, b, file } = await setup(t)
  apply(a, project)
  // A legitimate large project can have hundreds of grants. Construct the
  // same state in memory and commit it once, without a thousand SQL writes.
  const state = { roles: [...roles, ...['d', 'e'].map(id => ({ ...roles[2], name: '助手' + id, id }))],
    shared: {}, projects: { [a.scope]: {} } }
  const rows = Array.from({ length: 200 }, (_, i) => ({ key: '键' + i, text: '结果', pinned: false }))
  for (const r of state.roles) {
    state.projects[a.scope][r.id] = encodeMemories(rows)
    if (r.id === 'ze') continue
    for (const row of rows) changeKnowledge(state, a.scope, r.id, 'project',
      { ...project, op: 'correct', ...row }, false, fingerprint)
  }
  const fixture = new DatabaseSync(file)
  try {
    const prior = JSON.parse(fixture.prepare('SELECT body FROM archive_v2 WHERE id=1').get().body)
    fixture.prepare('UPDATE archive_v2 SET body=? WHERE id=1').run(JSON.stringify({ ...prior, ...state }))
  } finally { fixture.close() }
  assert.equal(view(a).notes.ze.length, 1000)
  // At the limit a migration may add a shared item while removing one
  // locally held project note. Only the final authorized set must fit.
  const replacement = { roles: [roles[1]], notes: { ze: [{ scope: 'shared', key: '迁入偏好', text: '更紧凑', pinned: false }] },
    erasures: [{ scope: 'project', id: 'ze', digest: fingerprint(['project', 'ze', '键1']) }] }
  const trial = a.run({ op: 'preview', data: replacement })
  const decisions = { [trial.conflicts[0].index]: 'incoming' }
  assert.deepEqual(a.run({ op: 'preview', data: replacement, choices: decisions }).conflicts, [])
  const full = a.run({ op: 'merge', operationId: randomUUID(), data: replacement, choices: decisions,
    expectedRevision: trial.revision, confirmErasures: true })
  assert.equal(full.notes.ze.length, 1000)
  assert.ok(full.notes.ze.some(n => n.key === '迁入偏好'))
  assert.ok(!full.notes.ze.some(n => n.key === '键1' && !n.receivedFrom))
  const before = revision(b)
  assert.throws(() => apply(b, share, 'ze', 'shared'), /过多/)
  assert.equal(revision(b), before)
  assert.equal(view(a).notes.ze.length, 1000)
  apply(a, { op: 'forget', key: '键0' }, 'lan')
  assert.equal(view(a).notes.ze.length, 999)
  apply(b, share, 'ze', 'shared')
  assert.equal(view(a).notes.ze.length, 1000)
})

test('绑定 CLI · 实际参数、两种回退选择、幂等重试和 Markdown 入口边界', async t => {
  const { a, player } = await setup(t)
  const cli = fileURLToPath(new URL('../src/bot.mjs', import.meta.url))
  const run = (args, ok = true, bound = true) => {
    const flags = bound ? ['--environment', player.environmentId, '--project', player.projectId] : []
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'role',
      'forget', '小岚', key, '--json', '--home', player.home, '--root', player.root, ...flags, ...args],
      { cwd: player.root, encoding: 'utf8', windowsHide: true, timeout: 12_000 })
    assert.ifError(result.error)
    assert.equal(result.status, ok ? 0 : 2, result.stderr)
    return JSON.parse(ok ? result.stdout : result.stderr)
  }
  apply(a, share, 'lan', 'shared')
  apply(a, project)
  const rev = revision(a)
  assert.match(run(['--permanent', '--revision', rev], false).message, /核对/)
  run(['--permanent'], false, false)
  run(['--mask-shared', '--use-shared', '--revision', rev], false)
  run(['--shared', '--mask-shared', '--revision', rev], false)
  assert.equal(revision(a), rev)
  const args = ['--permanent', '--mask-shared', '--revision', rev]
  const saved = run(args)
  assert.ok(saved.written && saved.permanent && saved.maskShared && !saved.executed)
  assert.equal(run(args).written, false)
  assert.deepEqual(terms(view(a)), [])
  apply(a, project)
  run(['--permanent', '--use-shared', '--revision', revision(a)])
  assert.deepEqual(terms(view(a)), [share.text])
})

test('K03 · 同文同来源也比较历史、确认时间与确认人，采用时不丢失失效原因', async t => {
  const { a } = await setup(t)
  const saved = apply(a, { ...project, confirmRecipients: false, meta: { ...decision, recipients: [] } })
  const prior = saved.notes.lan[0]
  for (const patch of [{ confirmedAt: '2024-01-01T00:00:00.000Z' }, { confirmedBy: '原设备用户' }]) {
    const data = { roles, notes: { lan: [{ ...prior, meta: { ...prior.meta, ...patch } }] } }
    assert.equal(a.run({ op: 'preview', data }).conflicts.length, 1)
  }
  const history = [{ text: '老的排版规则', reason: '原约定撤回', endedAt: '2024-01-01T00:00:00.000Z' }]
  const data = { roles, notes: { lan: [{ ...prior, meta: { ...prior.meta, history } }] } }
  const plan = a.run({ op: 'preview', data })
  assert.equal(plan.conflicts.length, 1)
  const result = merge(a, data, 'restore-history', { [plan.conflicts[0].index]: 'incoming' })
  assert.deepEqual(result.notes.lan[0].meta.history, history)
  assert.equal(a.run({ op: 'preview', data }).conflicts.length, 0)
})

test('全局人设变化需连同其他项目可见视图检查大小，超限时保留可用档案', async t => {
  const { a, b, file } = await setup(t)
  apply(a, project)
  const readers = Array.from({ length: 32 }, (_, i) => ({ ...roles[1], name: '测试' + i, id: 'role' + i }))
  const state = { roles: [roles[0], ...readers], shared: {}, projects: {} }
  // Fit the first projection just under its transport limit. All actual
  // bodies are under 1000 characters. The projection has 32 recipients.
  const meta = { ...decision, recipients: readers.map(r => r.id) }
  const size = () => Buffer.byteLength(JSON.stringify(knowledgeView(state, a.scope)))
  let count = 0
  while (size() < 4_000_000) {
    changeKnowledge(state, a.scope, 'lan', 'project',
      { ...project, key: '样本' + (++count), text: '长'.repeat(1000), meta }, false, fingerprint)
  }
  assert.ok(size() < 4_180_000)
  const fixture = new DatabaseSync(file)
  try {
    const prior = JSON.parse(fixture.prepare('SELECT body FROM archive_v2 WHERE id=1').get().body)
    fixture.prepare('UPDATE archive_v2 SET body=? WHERE id=1').run(JSON.stringify({ ...prior, ...state }))
  } finally { fixture.close() }
  assert.ok(view(a).notes.lan.length)
  const before = revision(b)
  const data = { roles: readers.map(r => ({ ...r, soul: '大'.repeat(5000) })), notes: {} }
  const plan = b.run({ op: 'preview', data })
  const choices = Object.fromEntries(plan.conflicts.map(c => [c.index, 'incoming']))
  assert.throws(() => merge(b, data, 'large-profiles', choices), /过大/)
  assert.equal(revision(b), before)
  assert.ok(view(a).notes.lan.length)
})

test('迁移预览在冻结客户端前拒绝容量过大的资料，采用冲突值前可二次核验', async t => {
  const { a } = await setup(t)
  const profiles = Array.from({ length: 9 }, (_, i) => ({ ...roles[1], id: 'role' + i, name: '测试' + i }))
  const entries = Array.from({ length: 200 }, (_, i) => ({ key: '示例' + i,
    text: '字'.repeat(400), pinned: false, scope: 'project' }))
  const data = { roles: profiles, notes: Object.fromEntries(profiles.map(r => [r.id, entries])) }
  const before = revision(a)
  assert.throws(() => a.run({ op: 'preview', data }), /过大/)
  assert.equal(revision(a), before)
  const clash = { roles: [{ ...roles[0], soul: '更新设定' }], notes: {} }
  const preview = a.run({ op: 'preview', data: clash })
  const choices = { [preview.conflicts[0].index]: 'incoming' }
  assert.equal(a.run({ op: 'preview', data: clash, choices }).conflicts.length, 0)
  assert.equal(revision(a), before)
  assert.equal(view(a).roles[0].soul, roles[0].soul)
})

test('K02 · 恢复遮蔽备份时保留现有不能重新屏蔽，改名只影响新增条目', async t => {
  const { a } = await setup(t)
  apply(a, share, 'lan', 'shared')
  apply(a, project)
  apply(a, { op: 'forget', key, maskShared: true })
  merge(a, seed, 'masked-backup')
  const backup = a.backup('masked-backup')
  assert.equal(backup.notes.lan[0].masked, true)
  apply(a, { op: 'unmask', key }, 'lan', 'shared')
  const updated = { ...share, op: 'correct', text: '新跨项目顺序' }
  apply(a, updated, 'lan', 'shared')
  const choose = choice => {
    const { conflicts } = a.run({ op: 'preview', data: backup })
    assert.equal(conflicts.length, 1)
    return merge(a, backup, randomUUID(), { [conflicts[0].index]: choice })
  }
  assert.deepEqual(terms(choose('keep')), [updated.text])
  const renamed = choose({ rename: '另存标题' })
  assert.equal(renamed.notes.lan.find(n => n.key === '另存标题').masked, true)
  assert.deepEqual(terms(renamed), [updated.text])
  const replaced = choose('incoming')
  assert.equal(replaced.notes.lan.find(n => n.key === key).masked, true)
  assert.deepEqual(terms(replaced), [])
})

test('K02 · 迁移时同步遗忘项目值，明确预览同次迁入的回退值并允许额外屏蔽', async t => {
  const { a, b } = await setup(t)
  for (const [db, choice] of [[a, 'incoming'], [b, 'mask']]) {
    apply(db, project)
    const data = { roles, notes: { lan: [{ key, scope: 'shared', text: '跟随主语言', pinned: false }] },
      erasures: [{ scope: 'project', id: 'lan', digest: fingerprint(['project', 'lan', key]) }] }
    const plan = db.run({ op: 'preview', data })
    const choices = { [plan.conflicts[0].index]: choice }
    const preview = db.run({ op: 'preview', data, choices })
    assert.equal(preview.fallbacks[0].text, '跟随主语言')
    assert.equal(preview.fallbacks[0].masked, choice === 'mask')
    const after = db.run({ op: 'merge', data, operationId: randomUUID(), expectedRevision: plan.revision,
      choices, confirmErasures: true })
    assert.deepEqual(terms(after), choice === 'mask' ? [] : ['跟随主语言'])
  }
})

test('K03 · 明确选不同正文也必须进入本次召回，仍受有效期、条数和字数约束', () => {
  const key = '渲染后端'
  const own = { scope: 'project', key, text: 'DirectX', pinned: false }
  const grant = { ...own, receivedFrom: 'lan', text: 'Vulkan' }
  const queries = [own, grant]
  assert.equal(recallPlan(queries, own.text).conflicts.length, 1)
  const choices = { [key]: 'lan' }
  const plan = recallPlan(queries, own.text, { choices })
  assert.equal(plan.hits[0].note.text, 'Vulkan')
  assert.match(plan.hits[0].reason, /选择/)
  for (const option of [{ limit: 0 }, { budget: 2 }]) {
    const short = recallPlan(queries, own.text, { choices, ...option })
    assert.equal(short.hits.length, 0)
    assert.equal(short.omitted, 1)
  }
  const expired = { ...grant, meta: { expiresAt: '2020-01-01T00:00:00.000Z' } }
  assert.ok(!JSON.stringify(recallPlan([own, expired], own.text, { choices })).includes(grant.text))
})

test('K02 · 同步遗忘后还有获准的同名项目规则，预览如实说明项目值优先', async t => {
  const { a } = await setup(t)
  apply(a, project)
  apply(a, { ...project, text: '阿泽自己的旧布局', meta: { kind: 'decision', source: '旧项目' },
    confirmRecipients: false }, 'ze')
  const data = { roles: [roles[1]], notes: { ze: [{ scope: 'shared', key, text: share.text, pinned: false }] },
    erasures: [{ scope: 'project', id: 'ze', digest: fingerprint(['project', 'ze', key]) }] }
  const first = a.run({ op: 'preview', data })
  const choices = { [first.conflicts[0].index]: 'incoming' }
  const checked = a.run({ op: 'preview', data, choices })
  assert.equal(checked.fallbacks[0].projectRules, 1)
  const after = a.run({ op: 'merge', operationId: randomUUID(), data, choices,
    expectedRevision: first.revision, confirmErasures: true })
  assert.deepEqual(terms(after, 'ze'), [project.text])
})

test('K03 · 另一条规则过期后保留有效的本次选择，过期的选择本身不能保留', () => {
  const key = '渲染后端'
  const now = Date.parse('2026-12-24T10:00:00.000Z')
  const own = { scope: 'project', key, text: 'DirectX', pinned: false, meta: { expiresAt: new Date(now).toISOString() } }
  const other = { scope: 'project', key, text: 'Vulkan', pinned: false, receivedFrom: 'lan' }
  const data = [own, other]
  const choices = { [key]: 'lan' }
  assert.equal(recallPlan(data, 'DirectX', { now: now - 1 }).conflicts.length, 1)
  assert.equal(recallPlan(data, 'DirectX', { choices, now: now - 1 }).hits[0].note.text, other.text)
  assert.equal(recallPlan(data, 'DirectX', { choices, now }).hits[0].note.text, other.text)
  assert.deepEqual(recallPlan(data, 'DirectX', { choices: { [key]: '' }, now }).hits, [])
})

test('单层已满时，先移除明确遗忘的旧键再校验最终 200 条，不提交未解决的冲突', async t => {
  const { a } = await setup(t)
  const rows = Array.from({ length: 200 }, (_, i) => ({ key: '布局' + i, text: '旧值', scope: 'project', pinned: false }))
  const prior = merge(a, { roles, notes: { lan: rows } })
  const data = { roles, notes: { lan: [{ key: '新键', text: '新值', scope: 'project', pinned: false }] },
    erasures: [{ scope: 'project', id: 'lan', digest: fingerprint(['project', 'lan', rows[0].key]) }] }
  const plan = a.run({ op: 'preview', data })
  assert.equal(plan.conflicts.length, 1)
  const choose = value => ({ [plan.conflicts[0].index]: value })
  assert.throws(() => a.run({ op: 'preview', data, choices: choose('keep') }), /200/)
  assert.equal(revision(a), prior.revision)
  const reviewed = a.run({ op: 'preview', data, choices: choose('incoming') })
  assert.deepEqual(reviewed.conflicts, [])
  const result = a.run({ op: 'merge', expectedRevision: prior.revision, operationId: randomUUID(),
    data, choices: choose('incoming'), confirmErasures: true })
  assert.equal(result.notes.lan.length, 200)
  assert.equal(result.notes.lan.at(-1).text, '新值')
  assert.equal(result.notes.lan.some(n => n.key === rows[0].key), false)
})

test('连续版本核对仍读到另一连接的更正、撤回与遗忘记录状态', async t => {
  const { a, open, guard } = await setup(t)
  const second = await open()
  const before = revision(a)
  assert.equal(revision(a), before)
  const shared = apply(second, project)
  assert.equal(revision(a), shared.revision)
  assert.deepEqual(terms(view(a), 'ze'), [project.text])
  const changed = apply(second, { ...project, op:'correct', text:'修订值', meta: { ...decision, recipients:[] }, confirmRecipients:false })
  assert.equal(revision(a), changed.revision)
  assert.deepEqual(terms(view(a), 'ze'), [])
  const deleted = apply(second, { op:'forget', key })
  assert.equal(revision(a), deleted.revision)
  assert.equal(revision(a), deleted.revision)
  const incomplete = new DatabaseSync(guard)
  try { incomplete.exec("UPDATE epoch SET stamp='fixture'") } finally { incomplete.close() }
  assert.throws(() => revision(a), /遗忘记录不一致/)
})

test('批量导入后段出现已遗忘的键时不写入前面的新条目', async t => {
  const { a } = await setup(t)
  apply(a, project)
  const before = apply(a, { op:'forget', key })
  const body = Array.from({length: 199}, (_, i) => ({key:'新增'+i,text:'测试正文'}))
  const markdown = encodeMemories([...body,{key,text:'旧内容'}])
  assert.throws(() => a.run({op:'apply',operationId:randomUUID(),expectedRevision:before.revision,
    edit:{kind:'import',id:'lan',scope:'project',markdown}}),/遗忘/)
  assert.deepEqual(view(a), before)
})
