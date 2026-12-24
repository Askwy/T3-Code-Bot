#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { dataHome, list, openStore, text } from './store.mjs'
import { configure, identify, setOverview } from './projects.mjs'
import { checkPreviousThread, folder, workspace } from './workspace.mjs'
import { change, queue, start, status, withProjectFree } from './queue.mjs'
import { find, index, learn, lesson, searchLessons, updateLesson } from './memory.mjs'
import { openPanel } from './panel.mjs'
import { detect, isTreeRoot, listTrees, managedSite, setExclusion, setTree } from './trees.mjs'

const guide = fileURLToPath(new URL('../docs/dynamic-dev/GUIDE.md', import.meta.url))
const help = `dynamic-dev · 动态开发协作

  bot -                                  只读预览模型分工，从标准输入读取 JSON
  bot --help                             查看 bot 的项目管家与角色入口
  bot doctor                             本机只读环境检查
  bot use --help                         选择开发分工和本地模型偏好
  bot role --help                        独立人设、项目记忆和角色对话
  bot task --help                        独立任务库、执行记录和验收
  bot panel | bot find                   任务面板、离线快照和中文项目经验查询
  bot host --help                        T3 授权派工、回执、交接与恢复
  doctor                                 检查安装和本机数据库
  guide                                  主控操作说明与完整示例
  panel [--demo]                         打开实时协作面板，可切换为示例
  panel --snapshot <文件.html>           保存当前视图，方便在对话中展示
  enable <目录>                          默认托管该目录及现有和未来的子项目
  disable <目录>                         取消该目录的托管，未托管时移除单项目入口
  enable <目录> --single                 只为单个项目添加入口
  disable <目录> --single                只移除单项目入口
  enable-tree | disable-tree <目录>      显式开启或取消目录托管，兼容旧命令
  exclude <子目录>                       将该项目及其后代排除在托管范围外
  include <子目录>                       恢复该子目录的托管
  trees                                  查看托管目录、排除项和全局入口状态
  detect [目录]                          查询实际生效范围和项目根目录
  context                                项目概况、经验索引和待办工作
  overview <文本或 ->                    更新项目概况
  bind --new | bind --reuse <原标签>      新登记的项目经用户确认选择经验归属

  start <目标或 -> [--risk high|weak]     登记新需求并自动打开协作面板
  queue | status <需求号>                 查询本项目的队列或完整进度
  wait <需求号> [--seconds 35]            等待写入权，超时后可继续查看
  report <需求号> <JSON 文件或 ->         更新阶段、智能体分工与下一位接手者
  checkpoint <需求号> <JSON 文件或 ->     保存已完成、待验证、成果位置和下一步
  hold <需求号> <原因或 ->                等用户答复，继续持有写入权
  resume <需求号> <核对说明或 ->          处理完等待事项后继续
  takeover <需求号> <JSON 文件或 ->       核实现场后从其他会话接管
  finish | cancel <需求号> <JSON 文件或 ->   交付或结束，释放写入权

  learn <JSON 文件或 ->                   记录待验证经验
  find <检索词> [--cross] [--explain]     本项目或跨项目通用摘要，可显示命中原因
  lesson <经验号>                         查本项目的案例和修订记录
  assess | revise | retire <经验号> <JSON 文件或 ->   验证、修订或停用经验

默认使用当前目录和 T3 对话身份。可用 --root 指定目录。
- 从标准输入读取。start - 可以接收 JSON 计划或纯文本目标。`

function readText(value) {
  return value === '-' ? readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim() : value
}

function object(value) {
  const data = JSON.parse(value)
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('需要 JSON 对象')
  return data
}

function input(value) {
  if (!value) throw new Error('请提供 JSON 文件或用 - 从标准输入读取，示例见 dynamic-dev guide')
  return object(value === '-' ? readText(value) : readFileSync(value, 'utf8').replace(/^\uFEFF/, ''))
}

function args() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' }, actor: { type: 'string' }, 'project-id': { type: 'string' },
      new: { type: 'boolean' }, reuse: { type: 'string' }, cross: { type: 'boolean' },
      explain: { type: 'boolean' },
      single: { type: 'boolean' },
      seconds: { type: 'string' }, key: { type: 'string' }, risk: { type: 'string' },
      demo: { type: 'boolean' }, snapshot: { type: 'string' }, json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  const [action = 'help', first, second, ...rest] = positionals
  const pair = ['report', 'checkpoint', 'hold', 'resume', 'takeover', 'finish', 'cancel', 'assess', 'revise', 'retire']
  if (rest.length || (second !== undefined && !pair.includes(action))) {
    throw new Error('参数过多，请为含空格的路径和文字加引号')
  }
  const options = { ...values, projectId: values['project-id'] }
  if (values.single && !['enable', 'disable'].includes(action)) throw new Error('--single 仅适用于 enable 或 disable')
  if ((values.new || values.reuse) && action !== 'bind') throw new Error('标签的选择只适用于 bind')
  if (values.cross && action !== 'find') throw new Error('--cross 仅适用于 find')
  if (values.explain && action !== 'find') throw new Error('--explain 仅适用于 find')
  if ((values.demo || values.json || values.snapshot) && action !== 'panel') throw new Error('此选项仅用于 panel')
  return { action: values.help ? 'help' : action, first, second, options }
}

async function run(db, { action, first, second, options }) {
  if (action === 'panel') return openPanel(db, options)
  if (action === 'doctor') {
    const check = db.prepare('PRAGMA quick_check').get().quick_check
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (check !== 'ok' || !readFileSync(guide, 'utf8').trim()) throw new Error('数据库或操作说明检查失败')
    return { ready: true, schema: version, home: dataHome(), guide, node: process.version }
  }
  if (action === 'trees') return listTrees(db)
  if (action === 'detect') return detect(db, first || options.root || '.')
  const configuring = ['enable', 'disable'].includes(action)
  if (configuring && !first) throw new Error('请指定目录，可用 . 表示当前目录')
  const manageTree = !options.single && (action === 'enable' || (action === 'disable' && isTreeRoot(db, first)))
  if (manageTree || ['enable-tree', 'disable-tree', 'exclude', 'include'].includes(action)) {
    if (!first) throw new Error('请提供明确的目录，可用 . 表示当前目录')
    if (process.env.T3CODE_THREAD_ID && workspace('.', options).child) {
      throw new Error('托管范围由主控对话管理，委派线程请交回主控处理')
    }
    if (action === 'exclude' || action === 'include') return setExclusion(db, first, action === 'exclude')
    return setTree(db, first, action === 'enable' || action === 'enable-tree')
  }
  if (action === 'bind' && !options.new && !options.reuse) throw new Error('请明确选择 --new 或 --reuse 原标签')
  const root = configuring ? first : options.root || '.'
  const current = workspace(root, options)
  const owner = current.owner
  if (current.child) {
    if (action === 'context') return { delegated: true, instruction: '沿用主控分工和写入权，将结果交回主控。' }
    throw new Error('委派线程应由主控协调，避免重复登记或释放写入权')
  }
  const entry = detect(db, current.root)
  if (entry.source === 'excluded') {
    if (action === 'context') return { ...entry, requests: [] }
    if (action === 'start') throw new Error(`当前目录已排除，可用 dynamic-dev include "${entry.excludedBy}" 恢复托管`)
  }
  const site = managedSite(current, entry, configuring)
  const project = identify(db, site, {
    exact: configuring || action === 'bind', separate: options.new, reuse: options.reuse,
  })
  const tag = project.tag
  if (configuring) {
    const local = withProjectFree(db, tag, site.root, () => configure(site.root, action === 'enable'))
    return { ...local, tag, guide, effective: detect(db, site.root) }
  }
  switch (action) {
    case 'bind':
      return project
    case 'context':
      return { project, entry, guide, index: index(db, tag), requests: queue(db, tag, owner) }
    case 'overview':
      return setOverview(db, project, readText(first))
    case 'start': {
      const value = readText(first)
      const plan = first === '-' && value.startsWith('{') ? object(value) : { goal: value }
      if (options.key) plan.key = options.key
      if (options.risk) plan.risk = options.risk
      const others = list(plan.also ?? [], '其他写入目录 also').map(dir => folder(path.resolve(site.root, dir)))
      const { isNew, ...request } = start(db, tag, owner, plan, [project.root, site.root, ...others])
      // UI errors must not turn an already committed registration into a failed start.
      if (isNew) {
        try {
          await openPanel(db, { root: site.root, tag, requestId: request.id })
        } catch (error) {
          console.warn('需求已经登记，面板未能自动打开。' + error.message)
        }
      }
      return request
    }
    case 'queue':
      return queue(db, tag, owner)
    case 'status':
    case 'wait': {
      const seconds = action === 'wait' ? Number(options.seconds ?? 35) : 0
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 55) throw new Error('等待时间为 0 至 55 秒')
      const deadline = Date.now() + seconds * 1000
      while (true) {
        const result = status(db, tag, owner, text(first, '需求号'))
        if (result.state !== 'queued' || Date.now() >= deadline) return result
        await pause(Math.min(1500, deadline - Date.now()))
      }
    }
    case 'hold':
    case 'resume':
      return change(db, tag, owner, text(first, '需求号'), action,
        action === 'hold' ? { reason: readText(second) } : { checked: readText(second) })
    case 'report':
    case 'checkpoint':
    case 'finish':
    case 'cancel':
      return change(db, tag, owner, text(first, '需求号'), action, input(second))
    case 'takeover': {
      const request = status(db, tag, owner, text(first, '需求号'))
      const transfer = input(second)
      if (request.mine) throw new Error('当前对话已经持有此需求，无需接管')
      const prior = checkPreviousThread(request.owner)
      if (prior === 'unknown' && transfer.confirmedByUser !== true) {
        throw new Error('T3 无法核实原会话。请核对现场，确认原写入已停止并取得用户移交决定后填写 confirmedByUser')
      }
      return change(db, tag, owner, first, action, transfer)
    }
    case 'find':
      return (options.explain ? searchLessons : find)(db, tag, readText(first), options.cross)
    case 'learn':
      return learn(db, tag, input(first))
    case 'lesson':
      return lesson(db, tag, text(first, '经验号'))
    case 'assess':
    case 'revise':
    case 'retire':
      return updateLesson(db, tag, text(first, '经验号'), action, input(second))
    default:
      throw new Error(help)
  }
}

async function main() {
  const command = args()
  if (command.action === 'help') return help
  if (command.action === 'guide') return readFileSync(guide, 'utf8')
  const db = openStore()
  try {
    return await run(db, command)
  } finally {
    db.close()
  }
}

try {
  const result = await main()
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
