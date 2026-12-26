import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import { openArchive } from './archive.mjs'
import { endpoint, maxPacket, seal, unseal } from './archive-wire.mjs'
import { fail, fields, fingerprint } from './task-store.mjs'
import { runRole, validateRoleRequest } from './roles.mjs'
import { memoryKeyId } from './role-memory.mjs'
import { recallPlan } from './knowledge.mjs'

const help = [
  'bot archive · 可选的本机统一档案',
  '  serve       连接本机面板，退出即失效。请勿分享连接码',
  '  read        读取角色、记忆与修订（私有）',
  '  legacy      预览旧档案，用 --name 和 --id 指定映射',
  '  backups     列出当前项目的迁移备份编号',
  '  backup      用 --id 读取迁移前档案',
  '  -           从标准输入提交 read、check、preview、merge 或 apply JSON',
  '传面板给出的 --binding，或同时传 --environment 和 --project。',
  '--root 指定实际工程目录（默认当前目录），--home 指定工程外的数据目录。',
].join('\n')
function invalid() { fail('ROLE_ARCHIVE','请核对档案操作与身份。用 bot archive --help 查看说明。') }
function opts(values) {
  let { environment: environmentId, project: projectId } = values
  if (values.binding !== undefined) {
    if (environmentId !== undefined || projectId !== undefined || !/^[a-zA-Z0-9_-]{1,4096}$/.test(values.binding)) invalid()
    const ids = JSON.parse(Buffer.from(values.binding,'base64url').toString('utf8'))
    if (!Array.isArray(ids) || ids.length !== 2) invalid()
    ;[environmentId,projectId] = ids
  }
  return { environmentId,projectId,root:values.root ?? '.',home:values.home }
}
const safeError = e => /^(?:INVALID_(ROLE|MEMORY|REQUEST)|ROLE_|MEMORY_)/.test(e?.code ?? '') ?
  e.message : '本机档案操作失败，请检查连接、输入和数据目录。'

// One loopback service per scope. Desktop may omit Origin. A random, short-lived
// pairing key authenticates requests and replies independently of Origin.
export async function serveArchive(store) {
  const secret = randomBytes(32).toString('hex')
  const server = createServer({requestTimeout:10000,headersTimeout:5000},async (req,res) => {
    const origin = 't3code://app'
    const deny = () => {res.writeHead(403); res.end()}
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
        req.url !== endpoint || (req.headers.origin !== undefined && req.headers.origin !== origin)) return deny()
    res.setHeader('Access-Control-Allow-Origin',origin)
    res.setHeader('Cache-Control','no-store')
    if (req.method === 'OPTIONS') {
      res.writeHead(204,{'Access-Control-Allow-Methods':'POST','Access-Control-Allow-Headers':'Content-Type'})
      return res.end()
    }
    if (req.method !== 'POST' || req.headers['content-type'] !== 'application/octet-stream' ||
        !(Number(req.headers['content-length']) <= maxPacket)) return deny()
    try {
      const parts = []
      let total = 0
      for await (const bytes of req) {
        if ((total += bytes.length) > maxPacket) return deny()
        parts.push(bytes)
      }
      const request = await unseal(secret,'request',Buffer.concat(parts))
      fields(request,['requestId','binding','message'])
      if (typeof request.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(request.requestId)) return deny()
      let result
      try {
        if (request.binding !== store.scope) fail('ROLE_ARCHIVE','环境、项目或实际目录不匹配。')
        result = store.run(request.message)
      } catch (e) {
        result = {error:safeError(e), ...(e?.definitelyRejected === true ? {code:'REJECTED'} : {})}
      }
      const sealed = await seal(secret,'reply:' + request.requestId,result)
      res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':sealed.length})
      res.end(sealed)
    } catch { deny() }
  })
  await new Promise((resolve,reject) => {
    server.once('error',reject)
    server.listen(0,'127.0.0.1',resolve)
  })
  return {server,code:server.address().port + '.' + secret}
}

function fromLegacy(values) {
  const { name,id } = values
  if (!name || !id) invalid()
  const get = (op,shared) => runRole({v:1,op:'role.' + op,name,
    ...(shared === undefined ? {} : {shared})},values)
  const role = {id,name,avatar:'he',job:'自定义角色',soul:get('show').soul}
  const notes = [false,true].flatMap(shared => get('memories',shared).entries
    .map(entry => ({...entry,scope:shared ? 'shared' : 'project'})))
  return {roles:[role],notes:{[id]:notes}}
}
export async function runArchiveCommand(args,readInput) {
  let store
  try {
    if (!args.length || args.includes('--help')) return console.log(help)
    const {positionals,values,tokens} = parseArgs({args,allowPositionals:true,tokens:true,
      options:Object.fromEntries(['environment','project','home','root','binding','name','id'].map(k=>[k,{type:'string'}]))})
    const cmd = positionals[0]
    if (positionals.length !== 1 || !['serve','read','legacy','backups','backup','-'].includes(cmd) ||
        tokens.length !== 1 + Object.keys(values).length ||
        (values.name && cmd !== 'legacy') || (values.id && !['legacy','backup'].includes(cmd))) invalid()
    store = await openArchive(opts(values))
    if (cmd === 'serve') {
      const {server,code} = await serveArchive(store)
      console.log('仅本机有效，按 Ctrl+C 断开。连接码请勿分享。\n' + code)
      await new Promise(resolve => server.once('close',resolve))
      return
    }
    let result
    if (cmd === 'legacy') {
      const data = {...fromLegacy(values),sourceScope:store.scope}
      result = {data,preview:store.run({op:'preview',data})}
    } else if (cmd === 'backups') result = store.backups()
    else if (cmd === 'backup') result = store.backup(values.id)
    else result = store.run(cmd === '-' ? readInput('-') : {op:'read'})
    console.log(JSON.stringify(result,null,2))
  } catch (e) {console.error(safeError(e));process.exitCode = 2}
  finally {store?.close()}
}

export async function runBoundRole(request,values) {
  validateRoleRequest(request, { bound: true })
  const store = await openArchive(opts(values))
  try {
    const view = store.run({op:'read'})
    const {op,name,text,key,shared,pinned,expectedRevision,limit,budget} = request
    if (request.v !== 1) invalid()
    const reply = data => ({v:1,mode:'role',op,name,written:false,revision:view.revision,
      ...data,executed:false,mayDispatch:false,action:null})
    if (op === 'role.list') return reply({names:view.roles.map(role=>role.name)})
    const role = view.roles.find(r=>r.name===name)
    if (!role && op !== 'role.create') fail('ROLE_ARCHIVE','统一档案中没有此角色。')
    const layer = shared ? 'shared' : 'project'
    const notes = role ? view.notes[role.id] : []
    if (op === 'role.show') return reply({soul:role.soul,id:role.id})
    if (op === 'role.memories') return reply({scope:layer,entries:notes.filter(n=>n.scope===layer)})
    if (op === 'role.chat' || op === 'role.recall') {
      const plan = recallPlan(notes, text, { limit, budget, matchesOnly: op === 'role.recall' })
      return reply({ contextOnly: true, ...(op === 'role.chat' ? { soul: role.soul } : {}),
        entries: plan.hits.map(({ note: { key, text, pinned, scope } }) => ({ key, text, pinned, scope })),
        explanations: plan.hits.map(({ note, reason }) => ({
          key: note.key, reason, scope: note.scope, recipient: role.name,
          source: note.meta?.source ?? '旧版记忆', ...(note.meta?.version ? { version: note.meta.version } : {}),
          ...(note.receivedFrom ? { from: view.roles.find(r => r.id === note.receivedFrom)?.name } : {}),
        })),
        conflicts: plan.conflicts.map(c => c.choices[0].key), omitted: plan.omitted })
    }
    let edit
    if (op === 'role.create') {
      if (role) invalid()
      edit = {kind:'profile',profile:{id:randomUUID(),name,soul:text,avatar:'he',job:'自定义角色'}}
    } else if (op === 'role.edit') edit = {kind:'profile',profile:{...role,soul:text}}
    else if (['role.remember','role.correct','role.forget'].includes(op)) {
      if (op === 'role.forget' && !shared && request.maskShared === undefined &&
          notes.some(n => n.scope === 'shared' && memoryKeyId(n.key) === memoryKeyId(key))) {
        fail('ROLE_ARCHIVE', '同键跨项目记忆可能重新生效。请先用 memories --shared 核对，再选择 --mask-shared 或 --use-shared。')
      }
      edit = {kind:request.permanent ? 'knowledge' : 'note',id:role.id,scope:layer,change:{op:op.slice(5),key,
        ...(text!==undefined?{text}:{}),...(pinned!==undefined?{pinned}:{}),
        ...(request.maskShared !== undefined ? {maskShared:request.maskShared} : {})}}
    } else invalid()
    if (op !== 'role.create' && !expectedRevision) fail('ROLE_ARCHIVE','请先读取统一档案，使用 --revision 指定刚读到的版本。')
    const revision = expectedRevision ?? view.revision
    const result = store.run({op:'apply',edit,expectedRevision:revision,operationId:fingerprint([revision,edit])})
    return reply({written:!result.replay,revision:result.revision,scope:layer,
      ...(request.permanent ? {permanent:true} : {}),
      ...(request.maskShared !== undefined ? {maskShared:request.maskShared} : {})})
  } finally {store.close()}
}
