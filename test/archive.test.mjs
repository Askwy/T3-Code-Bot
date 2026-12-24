import assert from 'node:assert/strict'
import { spawnSync, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openArchive } from '../src/archive.mjs'
import { runBoundRole, serveArchive } from '../src/archive-cli.mjs'
import { archiveScope, endpoint, seal, unseal } from '../src/archive-wire.mjs'

const bot = fileURLToPath(new URL('../src/bot.mjs', import.meta.url))
const lan = { id:'lan', name:'小岚', avatar:'lan', job:'设计师', soul:'用虚构播放器演练双语排版。' }
const ze = { id:'ze', name:'阿泽', avatar:'ze', job:'开发者', soul:'演练预览界面。' }
const note = (text, scope = 'project', key = '字幕布局') => ({ scope, key, text, pinned:false })
const sample = () => ({ roles:[lan,ze], notes:{ lan:[note('中文在上')], ze:[] } })
const read = archive => archive.run({ op:'read' })
const check = archive => archive.run({ op:'check' }).revision
const merge = (archive, data = sample(), choices = {}, operationId = randomUUID()) =>
  archive.run({ op:'merge', expectedRevision:check(archive), operationId, data, choices })
const edit = (id, op, text, scope = 'project', key = '字幕布局') =>
  ({ kind:'note', id, scope, change:{ op,key,...(text === undefined ? {} : {text}) } })
const apply = (archive, change) => archive.run({ op:'apply', operationId:randomUUID(),
  expectedRevision:check(archive), edit:change })
const options = scope => ({ home:scope.home, root:scope.root, environment:scope.environmentId, project:scope.projectId })
const binding = scope => Buffer.from(JSON.stringify([scope.environmentId,scope.projectId])).toString('base64url')
const args = (scope, ...words) => ['--disable-warning=ExperimentalWarning',bot,...words,'--root',scope.root,'--home',scope.home]
function cli(scope, words, input, status = 0) {
  const result = spawnSync(process.execPath,args(scope,...words),{ cwd:scope.root, windowsHide:true,
    encoding:'utf8', timeout:30000, input:input && JSON.stringify(input) })
  assert.ifError(result.error)
  assert.equal(result.status,status,result.stderr)
  if (status) { assert.equal(result.stdout,''); return result.stderr }
  return JSON.parse(result.stdout)
}

function fixture(t) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(path.join(parent,'bot-archive-'))
  const identity = lstatSync(base,{bigint:true})
  const stores = new Set()
  t.after(() => {
    for (const store of stores) store.close()
    const item = lstatSync(base,{bigint:true})
    assert.equal(realpathSync.native(base),base)
    assert.equal(path.dirname(base),parent)
    assert.ok(item.isDirectory() && !item.isSymbolicLink() && item.dev === identity.dev && item.ino === identity.ino)
    rmSync(base,{recursive:true,maxRetries:4})
  })
  const player = { environmentId:'test-env', projectId:'player', home:path.join(base,'vault'), root:path.join(base,'播放器') }
  const editor = { ...player, projectId:'editor', root:path.join(base,'剪辑器') }
  mkdirSync(player.root)
  mkdirSync(editor.root)
  return { player, editor, async open(scope = player) {
    const store = await openArchive(scope)
    stores.add(store)
    return store
  }, close(store) { stores.delete(store); store.close() } }
}

// Match the browser's protocol, including the desktop origin and per-request reply binding.
// Each request owns its socket so the disconnect check cannot reuse a pooled connection.
async function connect(store) {
  const { server, code } = await serveArchive(store)
  const [port,secret] = code.split('.')
  async function exchange(message, scope = store.scope) {
    const requestId = randomUUID()
    const body = await seal(secret,'request',{requestId,binding:scope,message})
    const packet = await new Promise((resolve,reject) => {
      const req = request({ host:'127.0.0.1',port,path:endpoint,method:'POST',agent:false,
        headers:{Origin:'t3code://app','Content-Type':'application/octet-stream','Content-Length':body.length} },res => {
        const buffers = []
        res.on('data', b => buffers.push(b))
        res.on('error',reject)
        res.on('end',() => resolve({status:res.statusCode,headers:res.headers,bytes:Buffer.concat(buffers)}))
      })
      req.setTimeout(5000,() => req.destroy(new Error('本机档案超时')))
      req.on('error',reject)
      req.end(body)
    })
    assert.equal(packet.status,200)
    assert.equal(packet.headers['cache-control'],'no-store')
    assert.equal(packet.headers['access-control-allow-origin'],'t3code://app')
    assert.equal(packet.headers['content-type'],'application/octet-stream')
    return unseal(secret,'reply:'+requestId,packet.bytes)
  }
  return { exchange, close:() => new Promise(resolve => server.close(resolve)) }
}

test('统一档案 M01/M05 · 真实回环与绑定 CLI 双向更正，断线拒绝旧预览，重连只读新值', async t => {
  const { player,editor,open } = fixture(t)
  const store = await open()
  const bridge = await connect(store)
  const bound = ['--binding',binding(player),'--json']
  try {
    assert.equal(await archiveScope(player),store.scope)
    const preview = await bridge.exchange({op:'preview',data:sample()})
    assert.equal(preview.added,3)
    const initial = await bridge.exchange({op:'merge',operationId:'first',expectedRevision:preview.revision,data:sample(),choices:{}})
    const before = cli(player,['role','memories','小岚',...bound])
    assert.equal(before.revision,initial.revision)
    assert.equal(before.entries[0].text,'中文在上')
    const corrected = cli(player,['role','correct','小岚','字幕布局','主语言在上','--revision',before.revision,...bound])
    assert.ok(corrected.written && !corrected.executed && !corrected.mayDispatch)
    const fresh = await bridge.exchange({op:'read'})
    assert.equal(fresh.revision,corrected.revision)
    assert.deepEqual(fresh.notes.lan,[note('主语言在上')])
    const back = await bridge.exchange({op:'apply',operationId:'update',expectedRevision:fresh.revision,
      edit:edit('lan','correct','随素材调整')})
    const chat = cli(player,['role','chat','小岚','字幕布局',...bound])
    assert.equal(chat.revision,back.revision)
    assert.equal(chat.entries[0].text,'随素材调整')
    const denied = await bridge.exchange({op:'read'},await archiveScope(editor))
    assert.ok(denied.error && !denied.roles && !denied.notes)
    assert.doesNotMatch(JSON.stringify(denied),/随素材调整/)
  } finally { await bridge.close() }
  const last = check(store)
  cli(player,['role','forget','小岚','字幕布局','--revision',last,...bound])
  await assert.rejects(bridge.exchange({op:'check'}))
  const again = await connect(store)
  try {
    const fresh = await again.exchange({op:'read'})
    assert.notEqual(fresh.revision,last)
    assert.deepEqual(fresh.notes.lan,[])
    const stale = await again.exchange({op:'apply',operationId:'retry',expectedRevision:last,edit:edit('lan','remember','旧值')})
    assert.ok(stale.error)
    assert.equal((await again.exchange({op:'check'})).revision,fresh.revision)
  } finally { await again.close() }
})

test('统一档案 M02/M07 · 项目与环境隔离，角色改名保留范围，拒绝同项目换目录', async t => {
  const { player,editor,open } = fixture(t)
  const a = await open()
  const b = await open(editor)
  const other = await open({...player,environmentId:'other-env'})
  merge(a)
  apply(a,edit('lan','remember','默认顺序','shared'))
  apply(b,edit('lan','remember','按素材顺序'))
  apply(b,edit('ze','remember','只给开发者'))
  const state = apply(a,{kind:'profile',profile:{...lan,name:'小蓝'}})
  assert.deepEqual(state.notes.lan,[note('中文在上'),note('默认顺序','shared')])
  assert.deepEqual(state.notes.ze,[])
  assert.deepEqual(read(other).roles,[])
  const chat = scope => runBoundRole({v:1,op:'role.chat',name:'小蓝',text:'字幕布局'},options(scope))
  assert.deepEqual((await chat(player)).entries,[note('中文在上')])
  assert.deepEqual((await chat(editor)).entries,[note('按素材顺序')])
  apply(b,edit('lan','forget'))
  assert.deepEqual((await chat(editor)).entries,[note('默认顺序','shared')])
  assert.deepEqual((await chat(player)).entries,[note('中文在上')])
  assert.throws(() => apply(a,{kind:'remove',id:'ze'}))
  await assert.rejects(async () => read(await open({...player,root:editor.root})))
  await assert.rejects(open({...player,home:path.join(player.root,'bad-home')}))
  assert.notEqual(check(a),check(b))
})

test('统一档案 M03 · 两个独立进程竞争同一修订，只提交一个操作', async t => {
  const { open, player } = fixture(t)
  const store = await open()
  const initial = merge(store)
  const race = text => new Promise(resolve => {
    execFile(process.execPath,args(player,'role','correct','小岚','字幕布局',text,'--revision',initial.revision,
      '--binding',binding(player),'--json'),{ cwd:player.root, windowsHide:true,timeout:30000 },
      (error,stdout,stderr) => resolve({code:error?.code ?? 0, text, result:JSON.parse(error ? stderr : stdout)}))
  })
  const replies = await Promise.all([race('布局甲'),race('布局乙')])
  assert.deepEqual(replies.map(r=>r.code).sort(),[0,2])
  const winner = replies.find(r=>r.code===0)
  const loser = replies.find(r=>r.code===2)
  assert.equal(winner.result.revision,check(store))
  assert.equal(read(store).notes.lan[0].text,winner.text)
  assert.match(loser.result.message,/版本|修订/)
})

test('统一档案 M03 · 应用、遗忘和重开后重放不复活，重复操作号拒绝改写', async t => {
  const { open,close } = fixture(t)
  let store = await open()
  merge(store)
  const update = {op:'apply',operationId:'once',expectedRevision:check(store),edit:edit('lan','correct','更新值')}
  const saved = store.run(update)
  const deleted = apply(store,edit('lan','forget'))
  close(store)
  store = await open()
  const replay = store.run(update)
  assert.equal(replay.replay,true)
  assert.equal(replay.appliedRevision,saved.revision)
  assert.equal(replay.revision,deleted.revision)
  assert.deepEqual(replay.notes.lan,[])
  assert.throws(() => store.run({...update,edit:edit('lan','remember','另一个值')}))
  assert.equal(check(store),deleted.revision)
})

test('统一档案 M04 · 迁移冲突逐项处理，未完成批次不改档案也不生成备份', async t => {
  const { player,editor,open,close } = fixture(t)
  let store = await open()
  const old = merge(store)
  const incoming = { roles:[{...lan,soul:'提出两组设计方案。'},ze],
    notes:{lan:[note('主语言在上'),note('保留字号','project','字号')]} }
  const plan = store.run({op:'preview',data:incoming})
  assert.equal(check(store),old.revision)
  assert.deepEqual(plan.conflicts.map(c=>c.kind),['profile','note'])
  assert.equal(plan.added,1)
  const [profile,value] = plan.conflicts
  assert.throws(() => merge(store,incoming,{[profile.index]:'incoming'}))
  assert.equal(check(store),old.revision)
  assert.equal(store.backups().length,1)
  const request = {op:'merge',operationId:'batch-two',expectedRevision:plan.revision,data:incoming,
    choices:{[profile.index]:'keep',[value.index]:{rename:'备用布局'}}}
  store.run(request)
  close(store)
  store = await open()
  const replay = store.run(request)
  assert.ok(replay.replay)
  assert.equal(replay.roles[0].soul,lan.soul)
  assert.deepEqual(replay.notes.lan,[note('中文在上'), note('主语言在上','project','备用布局'),
    note('保留字号','project','字号')])
  assert.deepEqual(store.backups().map(b=>b.id).filter(id=>id==='batch-two'),['batch-two'])
  const args = ['--binding',binding(player)]
  assert.deepEqual(cli(player,['archive','backup','--id','batch-two',...args]),JSON.parse(JSON.stringify(old)))
  assert.equal(cli(player,['archive','backups',...args])[0].id,'batch-two')
  const sibling = await open(editor)
  assert.deepEqual(sibling.backups(),[])
  assert.throws(()=>sibling.backup('batch-two'))
  const prior = store.backup('batch-two')
  assert.throws(()=>sibling.run({op:'preview',data:prior}),/不匹配/)
  assert.throws(()=>merge(sibling,prior),/不匹配/)
  const other = await open({...player,home:path.join(player.home,'alternate')})
  assert.throws(()=>other.run({op:'preview',data:prior}),/另一份档案/)
})

test('统一档案 M04 · 同名异 ID 不自动合并，改名保留不能覆盖已有键', async t => {
  const { open } = fixture(t)
  const store = await open()
  const old = merge(store)
  const data = {roles:[{...lan,id:'another'}],notes:{another:[note('不同角色的记忆')]}}
  const conflict = store.run({op:'preview',data}).conflicts[0]
  assert.equal(conflict.kind,'identity')
  assert.throws(()=>merge(store,data,{[conflict.index]:'incoming'}))
  assert.equal(check(store),old.revision)
  const after = merge(store,data,{[conflict.index]:'keep'})
  assert.equal(after.roles.length,2)
  assert.deepEqual(after.notes.lan,old.notes.lan)
  const next = {roles:[lan],notes:{lan:[note('另一条布局')]}}
  const key = store.run({op:'preview',data:next}).conflicts[0].index
  assert.throws(()=>merge(store,next,{[key]:{rename:'字幕布局'}}))
  assert.equal(check(store),after.revision)
})

test('统一档案 M06 · 恢复旧备份须明确决定遗忘项，新写入的无关字段不能丢', async t => {
  const { open,close } = fixture(t)
  let store = await open()
  merge(store)
  merge(store,sample(),{},'before-forget')
  apply(store,edit('lan','forget'))
  apply(store,edit('lan','remember','窄屏优先','project','宽度'))
  close(store)
  store = await open()
  const backup = store.backup('before-forget')
  const plan = store.run({op:'preview',data:backup})
  assert.deepEqual(plan.conflicts.map(c=>c.kind),['forgotten'])
  const key = plan.conflicts[0].index
  assert.throws(()=>merge(store,backup))
  assert.throws(()=>apply(store,{kind:'import',id:'lan',scope:'project',markdown:'## 字幕布局\n中文在上\n'}))
  assert.equal(check(store),plan.revision)
  const kept = merge(store,backup,{[key]:'keep'})
  assert.deepEqual(kept.notes.lan,[note('窄屏优先','project','宽度')])
  const renamed = merge(store,backup,{[key]:{rename:'历史布局'}})
  assert.deepEqual(renamed.notes.lan,[...kept.notes.lan,note('中文在上','project','历史布局')])
  const restored = merge(store,backup,{[key]:'incoming'})
  assert.deepEqual(restored.notes.lan,[...renamed.notes.lan,note('中文在上')])
  assert.equal(store.run({op:'preview',data:backup}).conflicts.length,0)
})

test('统一档案 CLI · 绑定入口与旧 Markdown 分离，显式预览后才能迁移', t => {
  const { player } = fixture(t)
  const legacy = (...words) => cli(player,['role',...words,'--json'])
  const bound = ['--binding',binding(player)]
  legacy('create','小岚','旧档案设计师')
  legacy('remember','小岚','字幕布局','旧版排版')
  legacy('remember','小岚','风格','简洁','--shared')
  assert.deepEqual(cli(player,['role','list',...bound,'--json']).names,[])
  const { data,preview } = cli(player,['archive','legacy','--name','小岚','--id','lan',...bound])
  assert.equal(preview.added,3)
  assert.deepEqual(cli(player,['archive','read',...bound]).roles,[])
  const migrated = cli(player,['archive','-',...bound],{op:'merge',data,choices:{},
    operationId:'legacy',expectedRevision:preview.revision})
  assert.deepEqual(migrated.notes.lan,[note('旧版排版'),note('简洁','shared','风格')])
  const editArgs = ['role','correct','小岚','字幕布局','新版排版','--json',...bound]
  cli(player,editArgs,undefined,2)
  cli(player,[...editArgs,'--revision',migrated.revision])
  const explicit = cli(player,['role','memories','小岚','--environment',player.environmentId,'--project',player.projectId,'--json'])
  assert.equal(explicit.entries[0].text,'新版排版')
  assert.equal(legacy('memories','小岚').entries[0].text,'旧版排版')
  cli(player,['archive','read',...bound,'--environment',player.environmentId],undefined,2)
  cli(player,['role','list','--binding','bad!','--json'],undefined,2)
})

test('统一档案 · 非法作用域、非布尔共享与未知字段均不可产生写入', async t => {
  const { player,open } = fixture(t)
  const store = await open()
  const { revision } = merge(store)
  const change = {v:1,op:'role.remember',name:'小岚',text:'不应被共享',key:'规则',expectedRevision:revision}
  for (const extra of [{shared:'false'},{shared:1},{shared:null},{scope:'other'},{pinned:'yes'},{root:'other'}]) {
    await assert.rejects(runBoundRole({...change,...extra},options(player)))
  }
  assert.throws(()=>apply(store,edit('lan','remember','不应被共享','unknown','规则')))
  assert.throws(()=>apply(store,{kind:'remove',id:'unknown'}))
  assert.equal(check(store),revision)
  assert.deepEqual(read(store).notes.lan,[note('中文在上')])
})

test('统一档案 G02 · 写入已提交但应用进程在回执前退出，重启后核对同一操作', async t => {
  const {player,open,close}=fixture(t)
  const first=await open()
  const message={op:'merge',operationId:'crash-case',expectedRevision:check(first),data:sample()}
  close(first)
  const source=new URL('../src/archive.mjs',import.meta.url).href
  const script="const {openArchive}=await import(process.argv[1]);"+
    "const store=await openArchive(JSON.parse(process.argv[2]));"+
    "store.run(JSON.parse(process.argv[3]));process.exit(71)"
  const child=spawnSync(process.execPath,['--input-type=module','-e',script,source,JSON.stringify(player),JSON.stringify(message)],
    {windowsHide:true,timeout:20000,encoding:'utf8'})
  assert.equal(child.status,71,child.stderr)
  assert.equal(child.stdout,'')
  const recovered=await open()
  const before=check(recovered)
  assert.equal(recovered.run(message).replay,true)
  assert.equal(check(recovered),before)
  assert.deepEqual(read(recovered).notes.lan,[note('中文在上')])
  assert.equal(recovered.backups().length,1)
})
