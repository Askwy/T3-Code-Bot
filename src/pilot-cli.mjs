import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import path from 'node:path'
import { openStore } from './store.mjs'
import { openTaskHome, fail } from './task-store.mjs'
import { identify } from './projects.mjs'
import { pathKey } from './workspace.mjs'
import { workspaceContext } from './task-cli.mjs'
import { board } from './board.mjs'
import { snapshot, openPanel } from './panel.mjs'
import { learn, searchLessons } from './memory.mjs'

const usage = {
  panel: `bot panel · 任务面板

  bot panel demo                                  查看离线示例概要
  bot panel demo --snapshot 示例.html               导出可交互的虚构数据
  bot panel --home 任务库 --root 工程               打开已安装的桌面面板
  bot panel --home 任务库 --snapshot 进度.html       保存当前工程的只读快照

加 --json 可读取当前工程的数据。仅 --snapshot 写出新文件，不覆盖已有文件。`,
  find: `bot find · 项目经验

  bot find --demo "更新后以前的存档打不开了"      用虚构数据试用
  bot find "自然语言问题" --home 任务库 --root 工程
  bot find "问题或关键词" --home 任务库 --cross

默认只搜索当前项目。--cross 只查看其他项目主动分享的通用条件和做法。
加 --json 获取匹配和原因。仅在本地查询，不调用外部模型。`,
}

function parse(cmd, args) {
  const panel = cmd === 'panel'
  const options = { root: { type: 'string' }, home: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }
  if (panel) options.snapshot = { type: 'string' }
  else Object.assign(options, { demo: { type: 'boolean' }, cross: { type: 'boolean' } })
  let parsed
  try {
    parsed = parseArgs({ args, tokens: true, strict: true, allowPositionals: true, options })
  } catch { fail('INVALID_ARGUMENT', '命令参数不正确，请查看 --help。') }
  const { values, positionals, tokens } = parsed
  if (!args.length || values.help) return { help: true }
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name)
  const demo = panel ? positionals[0] === 'demo' : values.demo === true
  if (flags.length !== new Set(flags).size || positionals.length !== (panel ? Number(demo) : 1) ||
      (demo && (values.home !== undefined || values.root !== undefined)) ||
      (values.snapshot !== undefined && (!/\.html?$/i.test(values.snapshot) || values.json)) ||
      (values.root !== undefined && !values.root.trim())) {
    fail('INVALID_ARGUMENT', '请核对示例、项目目录与输出格式。示例不能同时指定任务库。')
  }
  if (!demo && !values.home?.trim()) fail('HOME_REQUIRED', '请用 --home 指定版本 4 任务库，或使用示例。')
  return { ...values, demo, query: positionals[0] }
}

// Read-side lookup must never create a project or fall back to a sibling.
function scope(db, root, panel) {
  const { site, userId } = workspaceContext(db, {
    root: root ?? '.', actor: process.env.T3CODE_THREAD_ID ? undefined : 'local-viewer',
  })
  const rows = db.prepare(`SELECT DISTINCT p.tag,p.root,p.identity FROM projects p
    LEFT JOIN locations l ON l.project=p.tag WHERE l.folder=? OR p.root=?`)
    .all(pathKey(site.root), site.root)
  const bound = site.identity && rows.filter(p => p.identity === site.identity)
  const exact = bound?.length ? bound : rows.filter(p => p.identity == null)
  // A local task can predate a T3 identity binding. The task principal
  // remains authoritative only for this exact project and canonical root.
  if (panel && !exact.length) {
    const matches = db.prepare(`SELECT DISTINCT r.project,b.root FROM bot_requests b
      JOIN requests r ON r.id=b.request WHERE b.user_id=?`).all(userId)
      .filter(item => pathKey(item.root) === pathKey(site.root) && rows.some(p => p.tag === item.project))
    const tags = new Set(matches.map(item => item.project))
    if (tags.size === 1) return { tag: matches[0].project, root: site.root, userId, liveAllowed: false }
  }
  if (exact.length !== 1) fail('PROJECT_UNAVAILABLE', '没有唯一匹配的已登记项目，请回到对应项目或核对 --root。')
  return { tag: exact[0].tag, root: site.root, userId, liveAllowed: !!bound?.length }
}

function exampleSearch(opts) {
  const db = openStore(':memory:')
  try {
    const a = identify(db, { root: path.resolve('sample-a'), identity: null, repository: null })
    const b = identify(db, { root: path.resolve('sample-b'), identity: null, repository: null })
    learn(db, a.tag, {
      title: '旧版存档缺少新增字段', tags: ['读档', '兼容'],
      conditions: '升级后加载旧版本存档失败', practice: '为旧字段提供默认值，保留原文件并用旧版样本验证。',
      evidence: '虚构示例，覆盖旧格式和空存档', source: 'demo-a',
    })
    learn(db, a.tag, {
      title: '界面滚动卡顿', tags: ['界面', '帧率'], conditions: '快速滚动长列表时掉帧',
      practice: '先检查每帧重复加载与布局开销。', evidence: '虚构列表样本', source: 'demo-b',
    })
    learn(db, b.tag, {
      title: '内部迁移案例', tags: ['存档'], conditions: '项目专用格式', practice: '内部处理',
      evidence: '内部证据', source: 'private',
      portable: { conditions: '旧版本存档兼容问题', practice: '先备份，再用多版本样本验证读取。' },
    })
    return searchLessons(db, a.tag, opts.query, opts.cross)
  } finally { db.close() }
}

function searchText(result) {
  const title = 'bot · ' + (result.demo ? '示例 · ' : '') + (result.cross ? '跨项目通用做法' : '本项目经验')
  if (!result.matches.length) return title + '\n没有匹配的经验。可以补充模块、现象或报错关键词。'
  const lines = [title + ' · ' + result.matches.length + ' 项', '检索词  ' + result.terms.join('、')]
  for (const [i, { item, reasons }] of result.matches.entries()) {
    const title = result.cross ? item.conditions : item.title + (item.state === 'preferred' ? ' · 常用' : ' · 待验证')
    lines.push('', (i + 1) + '. ' + title)
    if (!result.cross) lines.push('   适用  ' + item.conditions)
    lines.push('   做法  ' + item.practice, '   命中  ' + reasons.join('、'))
  }
  return lines.join('\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '')
}

function panelResult(data, options) {
  const projected = { ...data, pilot: !!options.demo,
    projects: data.projects.filter(p => p.id === data.selected).map(({ id, name, open }) => ({ id, name, open })) }
  if (options.json) return projected
  if (options.snapshot) {
    const file = path.resolve(options.snapshot)
    writeFileSync(file, snapshot(projected), { flag: 'wx', mode: 0o600 })
    return '已导出当前项目的只读面板  ' + file
  }
  return ['bot · 离线示例 · 未访问真实任务库', ...data.tasks.map(job =>
    job.goal + '  ·  ' + job.stage + '  ·  ' + (job.bot?.holdsWrite ? '持有写入权' : '已释放')),
  '运行 .\\bot panel demo --snapshot 示例.html 后，可在浏览器内展开验收记录。'].join('\n')
}

async function execute(cmd, opts) {
  if (opts.help) return usage[cmd]
  const db = opts.demo ? null : openTaskHome(opts.home, { readOnly: true })
  try {
    const project = db && scope(db, opts.root, cmd === 'panel')
    if (cmd === 'find') {
      const report = opts.demo ? exampleSearch(opts) : searchLessons(db, project.tag, opts.query, opts.cross)
      const result = { demo: opts.demo, cross: !!opts.cross, ...report }
      return opts.json ? result : searchText(result)
    }
    if (opts.demo) {
      const { pilotDemo } = await import('./pilot-demo.mjs')
      return panelResult(pilotDemo(), opts)
    }
    if (!opts.snapshot && !opts.json) return await openPanel(db, { ...project, home: opts.home })
    const { data } = board(db, { root: project.root, selected: project.tag, viewerId: project.userId, exportOnly: true })
    return panelResult(data, opts)
  } finally { db?.close() }
}

export async function runPilotCommand(cmd, args) {
  try {
    const result = await execute(cmd, parse(cmd, args))
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
  } catch (error) {
    const system = error.errno !== undefined || error.syscall || error.code?.startsWith('ERR_')
    const message = error.code === 'EEXIST' ? '目标已存在，请选择新文件名。'
      : system ? '本机数据或输出路径不可用，请检查路径与权限。' : error.message
    console.error(JSON.stringify({ error: error.code ?? 'PILOT_ERROR', message }))
    process.exitCode = 2
  }
}
