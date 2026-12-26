import { parseArgs } from 'node:util'
import { roleDemo, rolePaths, runRole } from './roles.mjs'

const usage = `bot role · 持久化角色

  bot role demo                            体验虚构角色，不读写个人档案
  bot role create 小岚 "你是我的故事编辑"    建立人设
  bot role list                            查看角色
  bot role show 小岚                        查看人设
  bot role edit 小岚 "新的角色设定"          替换人设，保留记忆
  bot role remember 小岚 主角 "小满是修伞匠" 写入本项目的一条记忆
  bot role correct 小岚 主角 "小满是修钟匠"  纠正原记录
  bot role memories 小岚                    查看本项目的全部记忆
  bot role recall 小岚 "主角"               仅找相关记录
  bot role forget 小岚 主角                 忘记指定键
  bot role path 小岚                        仅在本机显示 Markdown 路径
  bot role chat 小岚 -- "主角是谁？"         为 T3 主对话准备人设和相关记忆
  bot "@小岚" -- "主角是谁？"               同上
  bot role -                                读取一条 UTF-8 JSON 操作

人设跟随角色。写入记忆时用 --shared 明确允许同一角色跨项目使用。
--pin 置顶，correct 可用 --unpin 取消置顶。--revision 可核对上次读到的版本。
chat 和 recall 可用 --limit 指定条数、--budget 指定字数，默认 8 条、1800 字。
--root 是实际项目目录。--home 是工程外的个人数据目录，默认用主目录下的 .bot。
--binding 选择面板统一档案，也可同时传 --environment 和 --project。省略时沿用旧 Markdown。
修改统一档案的既有角色或记忆时必须带 --revision，先用 show 或 memories 读取版本。
统一档案的 forget 可加 --permanent 永久清理。存在同键跨项目记忆时，先用 memories --shared 核对，
再选 --mask-shared 继续屏蔽或 --use-shared 恢复使用。已发消息、离线备份和他人收到的摘录不变。
--json 输出结构化结果。命令行不调用模型。项目管家继续使用原有 bot 入口。`

function invalid() {
  throw Object.assign(new Error('请用 bot role --help 核对命令、名称、记忆键和选项。'), { code: 'INVALID_ROLE_ARGUMENT' })
}

const arity = { demo: 0, list: 0, create: 2, show: 1, edit: 2, path: 1, remember: 3, correct: 3,
  forget: 2, memories: 1, recall: 2, chat: 2, '-': 0 }

function parse(args) {
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, strict: true, tokens: true, options: {
      home: { type: 'string' }, root: { type: 'string' }, json: { type: 'boolean' },
      binding: { type: 'string' }, environment: { type: 'string' }, project: { type: 'string' },
      shared: { type: 'boolean' }, pin: { type: 'boolean' }, unpin: { type: 'boolean' },
      permanent: { type: 'boolean' }, 'mask-shared': { type: 'boolean' }, 'use-shared': { type: 'boolean' },
      limit: { type: 'string' }, budget: { type: 'string' }, revision: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    } })
  } catch { invalid() }
  if (parsed.values.help || !args.length) return { cmd: 'help' }
  const { tokens, values: opts, positionals: [cmd, ...words] } = parsed
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  const enabled = cmd === 'demo' ? ['json'] : ['home', 'root', 'json']
  if (!['demo','path'].includes(cmd)) enabled.push('binding','environment','project')
  if (['remember', 'correct', 'forget', 'memories'].includes(cmd)) enabled.push('shared')
  if (['remember', 'correct'].includes(cmd)) enabled.push('pin')
  if (cmd === 'correct') enabled.push('unpin')
  if (cmd === 'forget' && (opts.binding || opts.environment || opts.project)) {
    enabled.push('permanent', 'mask-shared', 'use-shared')
    if (opts['mask-shared'] && opts['use-shared']) invalid()
  }
  if (['edit', 'remember', 'correct', 'forget'].includes(cmd)) enabled.push('revision')
  if (['chat', 'recall'].includes(cmd)) enabled.push('limit', 'budget')
  if (!Object.hasOwn(arity, cmd) || (words.length !== arity[cmd] && !(cmd === 'chat' && words.length === 1)) ||
      new Set(flags).size !== flags.length || flags.some(k => !enabled.includes(k)) ||
      (opts.pin && opts.unpin) || (cmd === 'path' && opts.json)) invalid()
  for (const key of ['home', 'root']) if (opts[key] !== undefined && !opts[key].trim()) invalid()
  const [name, first, second] = words
  const request = { v: 1, op: 'role.' + cmd }
  if (name !== undefined) request.name = name
  if (first !== undefined) {
    if (['remember', 'correct', 'forget'].includes(cmd)) request.key = first
    else request.text = first
  }
  if (second !== undefined) request.text = second
  if (opts.shared) request.shared = true
  if (opts.permanent) request.permanent = true
  if (opts['mask-shared'] || opts['use-shared']) request.maskShared = !!opts['mask-shared']
  if (opts.pin || opts.unpin) request.pinned = !!opts.pin
  if (opts.revision !== undefined) request.expectedRevision = opts.revision
  for (const key of ['limit', 'budget']) {
    if (opts[key] === undefined) continue
    if (!/^(?:0|[1-9]\d*)$/u.test(opts[key])) invalid()
    request[key] = Number(opts[key])
  }
  return { cmd, opts, request }
}

const label = { project: '本项目', shared: '此角色共享' }
const updates = { 'role.create': '已创建角色', 'role.edit': '已更新人设', 'role.remember': '已记住',
  'role.correct': '已纠正', 'role.forget': '已忘记指定记录' }

function format(data) {
  if (data.op === 'role.list') return data.names.length ? '我的角色  ' + data.names.join('、') : '尚无角色。用 bot role create 建立第一个角色。'
  const lines = ['bot · @' + data.name + (data.example ? ' · 虚构示例' : '')]
  if (data.scope) lines.push('范围  ' + label[data.scope])
  if (data.soul) lines.push('人设', data.soul)
  if (data.entries) {
    lines.push('记忆  ' + data.entries.length + ' 条')
    for (const e of data.entries) {
      const tags = [e.scope && label[e.scope], e.pinned && '置顶'].filter(Boolean)
      lines.push('  ' + e.key + (tags.length ? '（' + tags.join('、') + '）' : '') + '  ' + e.text.replaceAll('\n', '\n    '))
    }
  }
  if (Object.hasOwn(updates, data.op)) lines.push(data.written ? updates[data.op] : '记录已一致，没有改写。')
  if (data.explanations) for (const hit of data.explanations) {
    lines.push([hit.key, hit.reason, hit.source, hit.version, hit.from, '接收人 ' + hit.recipient].filter(Boolean).join(' · '))
  }
  if (data.omitted) lines.push('超出预算，省略 ' + data.omitted + ' 条完整记录。')
  if (data.conflicts?.length) lines.push('同名项目规则有分歧，已排除。请在面板选择或更正。' + data.conflicts.join('、'))
  if (data.permanent) lines.push('永久遗忘不清除已发送的历史、离线备份或他人收到的摘录。')
  if (data.maskShared) lines.push('本项目将继续屏蔽同键跨项目记忆。')
  else if (data.op === 'role.forget' && data.scope === 'project') {
    lines.push('仅移除本项目记录。同键的共享记忆若存在，仍会用于此角色。')
  }
  if (data.revision) lines.push('版本  ' + data.revision)
  if (data.contextOnly) lines.push('供当前对话参考。未保存本轮对话，未调用模型。')
  return lines.join('\n')
}

export async function runRoleCommand(args, readInput) {
  let json = args.includes('--json') || args[0] === '-'
  try {
    const { cmd, request, opts } = parse(args)
    if (cmd === 'help') return console.log(usage)
    if (cmd === 'path') {
      const p = rolePaths(request.name, opts)
      return console.log('人设  ' + p.soul + '\n共享  ' + p.shared + '\n本项目  ' + p.project)
    }
    if (cmd === '-') json = true
    const input = cmd === '-' ? readInput('-') : request
    const bound = ['binding','environment','project'].some(k => Object.hasOwn(opts,k))
    const data = cmd === 'demo' ? roleDemo() : bound ?
      await (await import('./archive-cli.mjs')).runBoundRole(input, opts) : runRole(input, opts)
    console.log(json ? JSON.stringify(data, null, 2) : format(data))
  } catch (error) {
    const known = /^(?:INVALID_(?:REQUEST|ROLE|MEMORY)|ROLE_|MEMORY_)/u.test(error?.code ?? '')
    const message = known ? error.message : '无法处理角色请求，请检查输入、角色档案和目录。'
    console.error(json ? JSON.stringify({ error: known ? error.code : 'ROLE_INPUT', message,
      action: null, executed: false, mayDispatch: false }) : 'bot · ' + message)
    process.exitCode = 2
  }
}
