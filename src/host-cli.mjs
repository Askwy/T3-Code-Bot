import { parseArgs } from 'node:util'
import { lstatSync, realpathSync } from 'node:fs'
import { identity, workspaceContext } from './task-cli.mjs'
import { openTaskHome, fail, identifier } from './task-store.mjs'
import { contains } from './workspace.mjs'
import { runHost, mergeWithHost, validateHostMessage, recoverHost, previewParallel } from './host.mjs'

const help = `bot host · T3 主控接口

  bot host demo [--json]                         内存演练，不连接真实模型
  bot host - --home 库 --policy 授权文件          从标准输入提交一份宿主操作
  bot host plan 需求号 --home 库 --policy 授权文件  核对并行计划，不预留或执行
  bot host recover 需求号 --home 库              核对接续步骤，不重发任务

支持 --root 工程。普通终端联测另需 --actor 会话名，T3 使用实际主控身份。
仅 host.dispatch 可显式添加 --prefs 目录，读取本地角色偏好。实际选型仍须获得本次授权。
授权文件由主控保管，放在目标工程外。仅首次提交可能返回 action。
host.merge 仅按外部授权自动整合已预览的本地成果，仍需重新验收。
由 T3 主控执行相应工具并提交回执。仅收到操作说明不代表宿主已执行。`

function options(args) {
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, tokens: true, options: {
      home: { type: 'string' }, root: { type: 'string' }, actor: { type: 'string' }, policy: { type: 'string' },
      prefs: { type: 'string' },
      help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
    } })
  } catch { fail('INVALID_ARGUMENT', '请使用 bot host --help 查看参数。') }
  const { values, positionals, tokens } = parsed
  if (values.help || !args.length) return { cmd: 'help' }
  const [cmd, requestId] = positionals
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(flags).size !== flags.length || !['demo', 'recover', 'plan', '-'].includes(cmd) ||
      positionals.length !== (['recover', 'plan'].includes(cmd) ? 2 : 1) ||
      (cmd === 'demo' && flags.some(k => k !== 'json')) ||
      (cmd !== 'demo' && !values.home?.trim()) ||
      ['-', 'plan'].includes(cmd) !== (values.policy !== undefined) ||
      (values.prefs !== undefined && (cmd !== '-' || !values.prefs.trim())) ||
      (values.root !== undefined && !values.root.trim())) {
    fail('INVALID_ARGUMENT', '请核对宿主子命令、授权文件与数据目录。')
  }
  return { cmd, requestId, ...values }
}

async function processInput(args, read) {
  const envelope = args.cmd === '-' ? read('-') : null
  if (envelope) validateHostMessage(envelope.message)
  else if (!['recover', 'plan'].includes(args.cmd)) fail('INVALID_REQUEST', '请输入一份宿主操作。')
  if (args.prefs && envelope.message.op !== 'host.dispatch') {
    fail('INVALID_ARGUMENT', '仅新派工可以指定 --prefs。原有执行按首次回执核对。')
  }
  const message = envelope?.message ?? { requestId: identifier(args.requestId, '需求号') }
  const db = openTaskHome(args.home, { readOnly: !envelope })
  try {
    const current = workspaceContext(db, args)
    const ctx = identity(db, current, message)
    if (args.cmd === 'recover') return recoverHost(db, ctx, message.requestId)
    const info = lstatSync(args.policy)
    const file = realpathSync.native(args.policy)
    if (!info.isFile() || info.nlink !== 1 || contains(ctx.root, file)) {
      fail('POLICY_PATH', '请将独立的授权文件放在受委派的工程目录之外。')
    }
    if (args.cmd === 'plan') return previewParallel(db, ctx, read(file), message.requestId)
    if (args.prefs) ctx.preferenceHome = args.prefs
    if (message.op === 'host.merge') return await mergeWithHost(db, ctx, read(file), envelope)
    return runHost(db, ctx, read(file), envelope)
  } finally { db.close() }
}

export async function runHostCommand(args, read) {
  try {
    const config = options(args)
    if (config.cmd === 'help') return console.log(help)
    const result = config.cmd === 'demo'
      ? (await import('./host-demo.mjs')).demoHost(config.json)
      : await processInput(config, read)
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
  } catch (error) {
    const system = error.errno !== undefined || error.syscall || error.code?.startsWith('ERR_')
    const code = system ? 'HOST_IO' : error.code ?? 'INVALID_HOST'
    const message = system ? '无法访问宿主授权文件、工作区或任务库。' : error.message
    console.error(JSON.stringify({ error: code, message, revision: error.revision, action: null, mayDispatch: false }))
    process.exitCode = 2
  }
}
