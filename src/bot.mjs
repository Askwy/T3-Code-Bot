#!/usr/bin/env node
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { parseArgs } from 'node:util'

const help = `bot · 模型分工与开发协作

  bot --version 或 bot -v                查看当前版本，支持 --json
  bot doctor                            只读检查本机环境
  bot doctor --installed                核对正式安装的任务库
  bot role demo                         体验有长期记忆的独立角色
  bot role --help                       创建角色、查看、纠正或忘记记忆
  bot archive --help                    连接面板与本机统一角色档案
  bot board --help                      连接本机任务看板，登记未执行的待办
  bot "@角色名" "问题"                   为当前 T3 主对话提取角色和相关记忆
  bot use demo                          查看示例主控、编码和审查分工
  bot use review kite/glide-1 --from demo
                                        仅预览本次替换审查模型
  bot use --help                        指定角色、保存或清除本地偏好
  bot demo                              使用随附的虚构目录
  bot models demo                       查看示例模型和限制
  bot preview <请求.json 或 ->           查看主控、编码、审查分工
  bot preview - --t3                    读取主控提供的 T3 快照
  bot -                                 标准输入输出 JSON
  bot task demo                         在内存中演练任务恢复与验收
  bot task --help                       显式使用独立任务库
  bot host --help                       T3 授权派工、回执、交接和恢复
  bot panel --help                      查看任务面板或导出离线快照
  bot find --help                       按中文描述查询项目经验

  --prompt "这次用我选的模型审查"         本次输入的预览指令
  --pick "实例标识/模型标识"               替换“我选的模型”，不改线程
  --prefs 目录 [--root 工程]              读取指定目录内的角色偏好
  --json                                输出机器可读结果
  --help                                显示帮助

安装版可用 --installed 代替 --home 查询 task list/status/check、panel 和 find。
模型预览始终只读。use 仅在明确传入 --save 和 --prefs 时保存偏好。`

const limit = 2 * 1024 * 1024

// Read a bounded UTF-8 document. Refuse devices, folders and oversized files.
function readInput(file) {
  if (file === '-' && process.stdin.isTTY) throw new TypeError('请通过管道传入 JSON，或指定请求文件。')
  const fd = file === '-' ? 0 : openSync(file, 'r')
  try {
    if (fd !== 0 && !fstatSync(fd).isFile()) throw new TypeError('请指定普通的 JSON 文件。')
    const data = Buffer.allocUnsafe(limit + 1)
    let size = 0
    while (size < data.length) {
      const n = readSync(fd, data, size, data.length - size)
      if (!n) break
      size += n
    }
    if (size > limit) throw new TypeError('请求过大，请只提供本次所需的模型目录，最多 2 MiB。')
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, size)))
    } catch {
      throw new TypeError('输入必须是完整的 UTF-8 JSON 文档。')
    }
  } finally {
    if (fd !== 0) closeSync(fd)
  }
}

function showVersion(args) {
  const json = args.includes('--json')
  let error = 'INVALID_ARGUMENT'
  try {
    if (args.length !== (json ? 2 : 1)) throw new Error()
    error = 'VERSION_UNAVAILABLE'
    const file = new URL('../package.json', import.meta.url)
    const info = lstatSync(file)
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error()
    const { name, version } = readInput(file)
    if (name !== 'bot' || typeof version !== 'string' || version.length > 128 ||
        !/^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/iu.test(version)) {
      throw new Error()
    }
    console.log(json ? JSON.stringify({ name, version }) : 'bot ' + version)
  } catch {
    const message = error === 'INVALID_ARGUMENT' ? '版本查询只接受 --json。' : '无法核对 bot 版本，请检查程序包。'
    console.error(json ? JSON.stringify({ error, message }) : 'bot · ' + message)
    process.exitCode = 2
  }
}

// Resolve one explicit selector, only for read operations. Parse option
// values before checking the subcommand so "--actor list -" cannot write.
async function readInstalledArgs(args) {
  const [cmd, ...rest] = args
  let parsed
  try {
    parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, tokens: true, options: {
      installed: { type: 'boolean' }, home: { type: 'string' }, root: { type: 'string' },
      actor: { type: 'string' }, snapshot: { type: 'string' }, cross: { type: 'boolean' },
      demo: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } })
  } catch { /* Invalid arguments are reported without disclosing their values. */ }
  const selectors = parsed?.tokens.filter(t => t.kind === 'option' && t.name === 'installed')
  if (selectors?.length !== 1 || parsed.values.home !== undefined || parsed.values.demo ||
      (cmd === 'task' && !['list', 'status', 'check'].includes(parsed.positionals[0])) ||
      (cmd === 'panel' && parsed.positionals.length)) {
    console.error(JSON.stringify({ error: 'INVALID_ARGUMENT', message: '正式库查询不能与 --home、示例或写入命令混用。' }))
    process.exitCode = 2
    return
  }
  const { installedHome } = await import('./doctor.mjs')
  const home = installedHome()
  if (!home) {
    console.error(JSON.stringify({ error: 'INSTALL_HOME_REQUIRED', message: '请通过已安装的 bot 启动，或改用 --home 指定任务库。' }))
    process.exitCode = 2
    return
  }
  rest[selectors[0].index] = '--home=' + home
  return [cmd, ...rest]
}

function readFlags(args) {
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, tokens: true, options: {
      json: { type: 'boolean' }, t3: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, pick: { type: 'string' }, prompt: { type: 'string' },
      prefs: { type: 'string' }, root: { type: 'string' },
    } })
  } catch {
    throw new TypeError('命令参数无效，请用 bot --help 查看示例。')
  }
  const flags = parsed.tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(flags).size !== flags.length) throw new TypeError('同一选项只能传入一次。')
  const { positionals: parts, values } = parsed
  if (values.help || !args.length) return { help: true }
  if ((values.prefs !== undefined && !values.prefs.trim()) ||
      (values.root !== undefined && (!values.root.trim() || !values.prefs))) {
    throw new TypeError('请用 --prefs 指定偏好目录，再按需指定 --root 工程目录。')
  }
  const [cmd, source, ...rest] = parts
  if (rest.length || !['demo', 'models', 'preview', '-'].includes(cmd) ||
      (['demo', '-'].includes(cmd) && source !== undefined)) {
    throw new TypeError('只支持 demo、models 或 preview。请用 bot --help 查看示例。')
  }
  const example = cmd === 'demo' || source === 'demo'
  if (values.t3 && example) throw new TypeError('示例不是 T3 快照，请移除 --t3。')
  return { ...values, example, models: cmd === 'models', json: !!values.json || cmd === '-',
    file: example ? new URL('../examples/demo.json', import.meta.url) : source ?? '-' }
}

async function requestFrom(input, flags) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('请提供 JSON 对象。')
  if (flags.t3 && (('op' in input && input.op !== 'policy.resolve') || ('v' in input && input.v !== 1))) {
    throw new TypeError('T3 快照仅支持只读预览。')
  }
  const request = flags.prompt === undefined ? input : { ...input, prompt: flags.prompt }
  if (!flags.t3) return request
  const { fromT3 } = await import('./t3-adapter.mjs')
  return fromT3(request)
}

function formatModels(result) {
  const lines = ['bot · 模型目录 · 只读预览', result.example
    ? '示例数据，不代表真实环境。' : '来自输入快照，未请求宿主，实际运行待验证。']
  for (const p of result.providers) {
    lines.push('', p.name + ' · ' + p.instanceId)
    for (const m of p.models) {
      const id = p.instanceId.includes('/') || m.id.includes('/')
        ? '实例 ' + p.instanceId + ' · 模型 ' + m.id : p.instanceId + '/' + m.id
      const opts = m.optionNames.length ? ' · 参数 ' + m.optionNames.join('、') : ''
      lines.push('  ' + id + (m.label === m.id ? '' : ' · ' + m.label) + opts)
    }
    if (p.access === 'summary') lines.push('  资料仅限摘要，需确认隔离条件。')
    if (p.restriction) lines.push('  ' + p.restriction)
    if (p.omittedModels) lines.push('  另有 ' + p.omittedModels + ' 个模型未列出。')
    else if (!p.models.length) lines.push('  未列出模型，须由宿主核实。')
  }
  if (!result.providers.length) lines.push('当前范围没有可展示的实例。')
  return lines.join('\n')
}

export async function runBot(args) {
  if (args[0] === 'board') {
    const { runBoardCommand } = await import('./board-cli.mjs')
    return runBoardCommand(args.slice(1))
  }
  if (args[0] === 'archive') {
    const { runArchiveCommand } = await import('./archive-cli.mjs')
    return runArchiveCommand(args.slice(1), readInput)
  }
  const flag = args[0] === '--json' ? args[1] : args[0]
  if (flag === '--version' || flag === '-v') return showVersion(args)
  const installed = args.indexOf('--installed')
  const end = args.indexOf('--')
  if (['task', 'panel', 'find'].includes(args[0]) && installed > 0 && (end === -1 || installed < end)) {
    args = await readInstalledArgs(args)
    if (!args) return
  }
  if (args[0] === 'role' || args[0]?.startsWith('@')) {
    const { runRoleCommand } = await import('./role-cli.mjs')
    return runRoleCommand(args[0] === 'role' ? args.slice(1) : ['chat', args[0].slice(1), ...args.slice(1)], readInput)
  }
  if (args[0] === 'doctor') {
    const { runDoctorCommand } = await import('./doctor.mjs')
    return runDoctorCommand(args.slice(1))
  }
  if (args[0] === 'use') {
    const { runUseCommand } = await import('./use-cli.mjs')
    return runUseCommand(args.slice(1), readInput, requestFrom)
  }
  if (args[0] === 'panel' || args[0] === 'find') {
    const { runPilotCommand } = await import('./pilot-cli.mjs')
    return runPilotCommand(args[0], args.slice(1))
  }
  if (args[0] === 'host') {
    const { runHostCommand } = await import('./host-cli.mjs')
    return runHostCommand(args.slice(1), readInput)
  }
  if (args[0] === 'task') {
    const { runTaskCommand } = await import('./task-cli.mjs')
    return runTaskCommand(args.slice(1), readInput)
  }
  const json = args.includes('--json') || args[0] === '-'
  try {
    const flags = readFlags(args)
    if (flags.help) return console.log(help)
    const input = readInput(flags.file)
    const { preview } = await import('./preview.mjs')
    const { formatPreview } = await import('./format.mjs')
    let request = await requestFrom(input, flags)
    if (flags.prefs) {
      const { loadPreferences, applyPreferences } = await import('./preferences.mjs')
      const { settings } = loadPreferences(flags.prefs, flags.root, input.environmentId)
      request = applyPreferences(request, settings.policies)
    }
    const result = preview(request, { ...flags, example: flags.example || input.environmentId === 'demo' })
    const text = flags.json ? JSON.stringify(result, null, 2)
      : flags.models ? formatModels(result) : formatPreview(result)
    console.log(text)
  } catch (err) {
    const known = /^(?:INVALID_)?PREFERENCE(?:_|$)/.test(err?.code) || err?.code === 'INVALID_SELECTION'
    const message = known ? err.message : err?.code === 'ENOENT' ? '没有找到输入文件。'
      : err?.code ? '无法读取输入，请核对文件、编码和权限。'
      : err instanceof TypeError ? err.message : '无法完成预览，请检查输入数据。'
    console.error(json ? JSON.stringify({ error: known ? err.code : 'INVALID_PREVIEW', message }) : 'bot · ' + message)
    process.exitCode = 2
  }
}

if (import.meta.main) await runBot(process.argv.slice(2))
