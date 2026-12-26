import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { openArchive } from '../src/archive.mjs'
import { serveArchive, runBoundRole } from '../src/archive-cli.mjs'
import { portableNotes } from '../src/knowledge.mjs'

// Load the panel's real state and wire adapters in a fresh Node module graph.
// No live frontend or user stores are involved. Only the UI's localStorage
// implementation is replaced. Requests cross an actual loopback socket.
async function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent, 'bot-knowledge-bridge-'))
  const identity = lstatSync(base, { bigint: true })
  const storage = new Map()
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } })
  const services = []
  t.after(async () => {
    if (prior) Object.defineProperty(globalThis, 'localStorage', prior)
    else Reflect.deleteProperty(globalThis, 'localStorage')
    for (const { server, store } of services) {
      if (server.listening) await new Promise(resolve => server.close(resolve))
      store.close()
    }
    const current = lstatSync(base, { bigint: true })
    assert.equal(realpathSync.native(base), base)
    assert.equal(path.dirname(base), parent)
    assert.ok(current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino)
    rmSync(base, { recursive: true, maxRetries: 4 })
  })
  const moduleFile = name => path.join(base, name + '.mjs')
  for (const name of ['storage', 'archive', 'rooms']) {
    const source = readFileSync(new URL('../t3/src/' + name + '.ts', import.meta.url), 'utf8')
    const code = stripTypeScriptTypes(source).replace(/from "\.\/core\/([a-z-]+\.mjs)"/gu,
      (_, file) => 'from "' + new URL('../src/' + file, import.meta.url).href + '"')
      .replace(/from "\.\/(rooms|archive|storage)"/gu, 'from "./$1.mjs"')
    writeFileSync(moduleFile(name), code, { flag: 'wx' })
  }
  const panel = await import(pathToFileURL(moduleFile('storage')).href)
  const bridge = await import(pathToFileURL(moduleFile('archive')).href)
  const rooms = await import(pathToFileURL(moduleFile('rooms')).href)
  const home = path.join(base, 'db')
  async function service(id, environmentId = 'demo') {
    const scope = { environmentId, projectId: id, root: path.join(base, id, '播放器') }
    mkdirSync(scope.root, { recursive: true })
    const store = await openArchive({ ...scope, home })
    const { server, code } = await serveArchive(store)
    services.push({ store, server })
    const exchange = message => bridge.exchange(scope, code, message)
    const cli = input => runBoundRole({ v: 1, ...input }, {
      environment: scope.environmentId, project: id, root: scope.root, home,
    })
    return { scope, store, code, exchange, server, cli }
  }
  return { bridge, panel, rooms, service, storage }
}

test('K01–K05 · 面板存储适配器经真实回环迁移和更正，授权到人，CLI 永久遗忘后旧预览不可发', async t => {
  const { panel, bridge, rooms, storage, service } = await fixture(t)
  const { scope, code, exchange, cli, server } = await service('player')
  const key = '字幕布局'
  const old = '首版中文在上'
  const current = '主语言随用户选择'
  const local = panel.editNote(scope, 'lan', { op: 'remember', scope: 'project', key, text: old }, panel.loadVault(scope).revision)
  const remote = await exchange({ op: 'read' })
  const data = { ...local, notes: portableNotes(local.notes) }
  const plan = await exchange({ op: 'preview', data })
  bridge.beginMigration(scope, remote)
  const saved = await exchange({ op: 'merge', data, operationId: randomUUID(), expectedRevision: plan.revision, choices: {} })
  bridge.connect(scope, code, saved)
  const next = await panel.saveKnowledge(scope, 'lan', { op: 'correct', scope: 'project', key, text: current,
    meta: { kind: 'decision', source: '验收结论', recipients: ['ze'] }, reason: '播放器已更新', confirmRecipients: true,
  }, saved.revision)
  assert.equal((await cli({ op: 'role.chat', name: '阿泽', text: key })).entries[0].text, current)
  const ze = next.roles.find(r => r.id === 'ze')
  const prompt = rooms.makeTurn(ze, panel.recall(next.notes.ze, key), '检查字幕布局')
  assert.ok(prompt.includes(current))
  for (const excluded of [old, '播放器已更新', '验收结论', 'recipients', 'receivedFrom', next.roles.find(r => r.id === 'lan').soul]) {
    assert.ok(!prompt.includes(excluded))
  }
  assert.equal(panel.exportNotes(next.notes.ze, 'project'), '')
  assert.equal(next.notes.lan[0].meta.history[0].text, old)
  assert.deepEqual(next.notes.chen, [])
  const replay = await cli({ op: 'role.forget', name: '小岚', permanent: true, key, expectedRevision: next.revision })
  assert.equal(replay.permanent, true)
  await assert.rejects(bridge.verifyArchive(scope, next.revision), /更新/)
  assert.ok(!JSON.stringify(bridge.connection(scope).cache).includes(current))
  const fresh = await bridge.refreshArchive(scope)
  assert.deepEqual(fresh.notes.ze, [])
  assert.deepEqual(fresh.notes.lan, [])
  await assert.rejects(panel.importKnowledge(scope, 'lan', '## ' + key + '\n' + old, 'project', fresh.revision), /遗忘/)
  assert.ok(!JSON.stringify([...storage]).includes(code))
  await new Promise(resolve => server.close(resolve))
  await assert.rejects(bridge.verifyArchive(scope, fresh.revision), /未连接/)
  bridge.disconnect(scope)
  assert.deepEqual(panel.loadVault(scope).notes.lan, [])
  await assert.rejects(panel.saveKnowledge(scope, 'lan', { op: 'forget', key, scope: 'project' }, fresh.revision), /未连接/)
})

test('K02/K04 · 跨项目资料永久遗忘后立即清空另一个已绑定窗口的旧投影', async t => {
  const { panel, bridge, service } = await fixture(t)
  const a = await service('player')
  const b = await service('sibling')
  const data = panel.loadVault(a.scope)
  const first = await a.exchange({ op: 'read' })
  bridge.beginMigration(a.scope, first)
  const initial = await a.exchange({ op: 'merge', data, operationId: randomUUID(), expectedRevision: first.revision })
  bridge.connect(a.scope, a.code, initial)
  const change = { op: 'remember', scope: 'shared', key: '常用偏好', text: '习惯短句', confirmShared: true,
    meta: { kind: 'preference', source: '本人输入' } }
  const saved = await panel.saveKnowledge(a.scope, 'lan', change, initial.revision)
  const prior = await b.exchange({ op: 'read' })
  bridge.connect(b.scope, b.code, await b.exchange({ op: 'bind', expectedRevision: prior.revision }))
  assert.equal(panel.loadVault(b.scope).notes.lan[0].text, change.text)
  await panel.saveKnowledge(a.scope, 'lan', { op: 'forget', scope: 'shared', key: change.key }, saved.revision)
  assert.ok(!JSON.stringify(panel.loadVault(b.scope)).includes(change.text))
  assert.deepEqual((await bridge.refreshArchive(b.scope)).notes.lan, [])
  await assert.rejects(bridge.exchange(b.scope, a.code, { op: 'read' }), /不匹配/)
})

test('K04 · 迁移本地永久遗忘须核对目标同键，受管备份及空档案保护随之生效', async t => {
  const { panel, bridge, service } = await fixture(t)
  const { scope, exchange, code, store } = await service('player')
  const key = '布局顺序'
  const value = '原始机密正文'
  let local = panel.editNote(scope, 'lan', { op: 'remember', scope: 'project', key, text: value }, panel.loadVault(scope).revision)
  local = panel.editNote(scope, 'lan', { op: 'remember', scope: 'shared', key: '第二个键', text: '旧偏好' }, local.revision)
  const old = { ...local, notes: portableNotes(local.notes) }
  const remote = await exchange({ op: 'read' })
  const apply = async (data, choices = {}, confirmErasures = false) => exchange({
    op: 'merge', data, choices, operationId: randomUUID(), expectedRevision: (await exchange({ op: 'check' })).revision,
    ...(confirmErasures ? { confirmErasures } : {}),
  })
  const sample = { ...old, notes: { ...old.notes, lan: old.notes.lan.filter(n => n.scope === 'project') } }
  await apply(sample)
  await apply(sample)
  const copyId = store.backups()[0].id
  assert.ok(JSON.stringify(store.backup(copyId)).includes(value))
  local = await panel.saveKnowledge(scope, 'lan', { op: 'forget', scope: 'project', key }, local.revision)
  local = await panel.saveKnowledge(scope, 'lan', { op: 'forget', scope: 'shared', key: '第二个键' }, local.revision)
  const data = { ...local, notes: portableNotes(local.notes) }
  assert.equal(data.erasures.length, 2)
  assert.ok(!JSON.stringify(data).includes(value))
  const preview = await exchange({ op: 'preview', data })
  assert.equal(preview.conflicts[0].kind, 'erasure')
  assert.ok(!JSON.stringify(preview).includes(value))
  const choices = { [preview.conflicts[0].index]: 'incoming' }
  await assert.rejects(apply(data, choices))
  await assert.rejects(apply(data, {}, true))
  assert.equal((await exchange({ op: 'read' })).notes.lan.length, 1)
  bridge.beginMigration(scope, remote)
  const merged = await apply(data, choices, true)
  bridge.connect(scope, code, merged)
  assert.deepEqual(panel.loadVault(scope).notes.lan, [])
  for (const { id } of store.backups()) assert.ok(!JSON.stringify(store.backup(id)).includes(value))
  for (const note of old.notes.lan) {
    const markdown = '## ' + note.key + '\n' + note.text
    await assert.rejects(panel.importKnowledge(scope, 'lan', markdown, note.scope, merged.revision), /遗忘/)
  }
})

test('K04 · 所属角色已从客户端移除，遗忘标记仍迁移，旧档案不能静默恢复原文', async t => {
  const { panel, service } = await fixture(t)
  const { scope, exchange } = await service('deleted-owner')
  const initial = panel.loadVault(scope)
  const key = '待删规则'
  const value = '旧档案中的内容'
  const raw = panel.editNote(scope, 'lan', { op: 'remember', scope: 'project', key, text: value }, initial.revision)
  const gone = await panel.saveKnowledge(scope, 'lan', { op: 'forget', scope: 'project', key }, raw.revision)
  const source = panel.removePersona(scope, 'lan', gone.revision)
  assert.equal(source.roles.some(r => r.id === 'lan'), false)
  assert.equal(source.erasures?.length, 1)
  const combine = async (data, choices = {}) => exchange({ op: 'merge', data, operationId: randomUUID(),
    choices, expectedRevision: (await exchange({ op: 'check' })).revision, confirmErasures: true })
  await combine(raw)
  const preview = await exchange({ op: 'preview', data: source })
  assert.equal(preview.conflicts[0].kind, 'erasure')
  await assert.rejects(combine(source))
  const result = await combine(source, { [preview.conflicts[0].index]: 'incoming' })
  assert.deepEqual(result.notes.lan, [])
  const empty = await service('empty', 'clean')
  const first = await empty.exchange({ op: 'merge', operationId: randomUUID(), data: source,
    expectedRevision: (await empty.exchange({ op: 'check' })).revision, confirmErasures: true })
  assert.equal(first.roles.some(r => r.id === 'lan'), false)
  assert.equal((await empty.exchange({ op: 'preview', data: raw })).conflicts[0].kind, 'erased')
})

test('K04 · 两层同键的遗忘确认不受顺序影响，预览及提交使用相同选择', async t => {
  const { panel, service } = await fixture(t)
  const { scope, exchange } = await service('double')
  const key = '标题'
  const record = { op: 'remember', key, text: '跨项目' }
  const shared = panel.editNote(scope, 'lan', { ...record, scope: 'shared' }, panel.loadVault(scope).revision)
  const both = panel.editNote(scope, 'lan', { ...record, scope: 'project', text: '项目' }, shared.revision)
  const x = await panel.saveKnowledge(scope, 'lan', { op: 'forget', key, scope: 'shared' }, both.revision)
  const data = await panel.saveKnowledge(scope, 'lan', { op: 'forget', key, scope: 'project' }, x.revision)
  const remote = await exchange({ op: 'merge', operationId: randomUUID(), data: both,
    expectedRevision: (await exchange({ op: 'check' })).revision })
  const plan = await exchange({ op: 'preview', data })
  assert.equal(plan.conflicts.length, 2)
  const choices = Object.fromEntries(plan.conflicts.map(c => [c.index, 'incoming']))
  const next = await exchange({ op: 'merge', operationId: randomUUID(), expectedRevision: remote.revision,
    data, choices, confirmErasures: true })
  assert.deepEqual(next.notes.lan, [])
  assert.equal((await exchange({ op: 'preview', data: both })).conflicts.filter(c => c.kind === 'erased').length, 2)
})

test('迁移确认 · 只在本次事务确实回滚时解除本次冻结，不能清掉既有冻结或丢回执保护', async t => {
  const { panel, bridge, service } = await fixture(t)
  const { scope, exchange } = await service('rollback')
  const local = panel.loadVault(scope)
  const remote = await exchange({ op: 'read' })
  const pending = bridge.beginMigration(scope, remote)
  assert.ok(bridge.frozen(scope))
  bridge.rollbackMigration(scope, pending, Error('network failure'))
  assert.ok(bridge.frozen(scope))
  const existing = bridge.beginMigration(scope, remote)
  assert.equal(existing, undefined)
  const rejected = await exchange({ op: 'merge', data: local, choices: {}, expectedRevision: 'stale',
    operationId: randomUUID() }).catch(error => error)
  assert.equal(rejected.code, 'REJECTED')
  bridge.rollbackMigration(scope, existing, rejected)
  assert.ok(bridge.frozen(scope))
  bridge.rollbackMigration(scope, pending, rejected)
  assert.equal(bridge.frozen(scope), false)
  assert.equal((await exchange({ op: 'read' })).revision, remote.revision)
  assert.ok(panel.editNote(scope, 'lan', { op: 'remember', scope: 'project', key: '本机编辑', text: '可以继续' }, local.revision))
})

test('K04 · 最终合并封包超出上限时不冻结客户端，预览成功也必须核验完整请求', async t => {
  const { service, bridge } = await fixture(t)
  const { scope, code } = await service('packet')
  const { maxPacket } = await import('../src/archive-wire.mjs')
  const preview = { op: 'preview', data: { padding: '' }, choices: {} }
  const overhead = Buffer.byteLength(JSON.stringify({ requestId: randomUUID(), binding: 'a'.repeat(64), message: preview }))
  preview.data.padding = 'x'.repeat(maxPacket - 28 - overhead - 20)
  const send = await bridge.prepareExchange(scope, code, preview)
  assert.equal(typeof send, 'function')
  const final = { ...preview, op: 'merge', expectedRevision: 'b'.repeat(64), operationId: randomUUID() }
  await assert.rejects(bridge.prepareExchange(scope, code, final), /过大/)
  assert.equal(bridge.frozen(scope), false)
})
