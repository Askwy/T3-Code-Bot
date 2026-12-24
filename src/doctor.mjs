import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

const help = `bot doctor · 本机只读诊断

  bot doctor                    检查运行环境、命令入口和离线示例
  bot doctor --home 任务库       额外核对指定的版本 4 任务库结构
  bot doctor --installed        额外核对安装启动器绑定的正式任务库
  bot doctor --json             输出结构化结果

未指定 --home 或 --installed 时不读取任务库。诊断不启动 T3 或模型。`

// Enumerate all runtime files, including dependencies loaded only at the first
// real operation. Never execute an entry point merely to check its existence.
const modules = `artifacts attempts board bot catalog cli decisions deployment doctor dynamic-dev evidence format
  host-cli host-demo host-driver host-handoff host-policy host-receipt host-scope host-state host-switch
  host-thread host intent lesson-search memory model-fields panel-feed panel-live panel-task panel
  pilot-cli pilot-demo policy preference-store preferences preview projects public-text queue request
  role-cli role-memory role-store roles store t3-adapter task-cli task-demo task-migration task-store
  task-view tasks tracking trees use-cli workspace`.split(/\s+/u)
const assets = [
  ...modules.map(name => 'src/' + name + '.mjs'),
  'package.json', 'panel/view.html', 'examples/demo.json', 'examples/structured.json',
  'examples/incompatible.json', 'examples/host-fixture.json',
]
const desktop = ['DynamicDevPanel.exe', 'WebView2Loader.dll', 'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll', 'LICENSE.txt', 'NOTICE.txt']

// Check only files relative to this installation. The working directory can
// contain another project or an unrelated file with the same name.
function fileStatus(name) {
  const file = new URL('../' + name, import.meta.url)
  try {
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info) return 'absent'
    if (!info.isFile() || !info.size) return 'invalid'
    accessSync(file, constants.R_OK)
    return 'present'
  } catch { return 'invalid' }
}

function hasT3() {
  // A launcher is a discovery hint only. Never run it, inspect credentials,
  // follow paths relative to an untrusted project, or print candidates.
  const win = process.platform === 'win32'
  function found(file) {
    if (!path.isAbsolute(file) || (win && !/^[A-Za-z]:[\\/]/.test(file))) return false
    try {
      accessSync(file, win ? constants.F_OK : constants.X_OK)
      return statSync(file).isFile()
    } catch { return false }
  }
  if (process.env.T3CODE_CLI_PATH) return found(process.env.T3CODE_CLI_PATH)
  if (win) {
    const base = process.env.T3CODE_HOME || path.join(homedir(), '.t3')
    if (found(path.join(base, 'bin', 't3.cmd'))) return true
  }
  const names = win ? ['t3.cmd', 't3.exe'] : ['t3']
  return (process.env.PATH ?? '').split(path.delimiter).some(dir =>
    names.some(name => found(path.join(dir, name))))
}

// Only the installed launcher supplies this binding. Do not infer a directory
// from the current project, the user's profile, or the legacy data home.
export function installedHome() {
  const home = process.env.BOT_INSTALL_HOME
  if (!home || home !== home.trim() || /[\p{Cc}\p{Cf}]/u.test(home) ||
      !path.isAbsolute(home) || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/u.test(home))) return
  return home
}

async function diagnose({ home, installed }) {
  const checks = []
  const add = (id, status, message) => checks.push({ id, status, message })
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major > 24 || (major === 24 && minor >= 2)) add('node', 'ok', 'Node.js ' + process.versions.node)
  else add('node', 'error', '请使用 Node.js 24.2 或更高版本。')

  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(':memory:')
    try { db.prepare('SELECT 1').get() } finally { db.close() }
    add('sqlite', 'ok', '内置 SQLite 可在内存中运行。')
  } catch { add('sqlite', 'error', '内置 SQLite 不可用，请检查 Node.js 版本及启动参数。') }

  const missing = assets.filter(file => fileStatus(file) !== 'present')
  if (missing.length) add('package', 'error', '必要文件缺失或不可读，请重新解压完整发行包。')
  else add('package', 'ok', '核心命令入口与示例文件齐全。')

  try {
    const file = new URL('../examples/demo.json', import.meta.url)
    if (missing.includes('src/preview.mjs') || missing.includes('examples/demo.json') ||
        lstatSync(file).size > 2 * 1024 * 1024) throw new Error()
    const { preview } = await import('./preview.mjs')
    const input = JSON.parse(readFileSync(file, 'utf8'))
    const demo = preview(input, { example: true, models: true })
    if (!demo.preview || demo.executed !== false || demo.status !== 'planned' ||
        !demo.providers.some(p => p.models.length)) throw new Error()
    add('preview', 'ok', '已用虚构目录预览模型分工，未调用模型。')
  } catch { add('preview', 'error', '离线模型预览失败，请核对演示数据和程序版本。') }

  const parts = desktop.map(name => fileStatus('panel/' + name))
  if (parts.every(s => s === 'absent')) add('desktop', 'ok', '源码模式，可用 bot panel demo 试用面板。')
  else if (parts.some(s => s !== 'present')) add('desktop', 'warning', '桌面组件不完整，请重新解压 Windows x64 包。')
  else if (process.platform !== 'win32') add('desktop', 'warning', '桌面面板需要 Windows x64，可在此处导出 HTML 快照。')
  else add('desktop', 'ok', '桌面组件文件齐全，未验证 WebView2 运行时。')

  if (hasT3()) add('t3', 'ok', '发现 T3 命令入口，未检查登录或服务状态。')
  else add('t3', 'warning', '未发现 T3 命令入口，可继续离线试用。接入 T3 前请检查命令路径。')

  if (installed) home = installedHome()
  if (installed && !home) {
    add('taskHome', 'error', '未找到有效的安装目录绑定。请通过已安装的 bot 启动，或用 --home 指定任务库。')
  } else if (home !== undefined) {
    try {
      // Even SQLite mode=ro can create WAL/SHM files. Use the immutable
      // schema probe only. We never query task contents or recover a WAL.
      if (missing.includes('src/task-store.mjs')) throw new Error()
      const { probeTaskHome } = await import('./task-store.mjs')
      probeTaskHome(home)
      add('taskHome', 'ok', (installed ? '安装目录' : '指定目录') + '通过版本 4 任务库结构检查。')
    } catch (error) {
      const message = error.code === 'TASK_HOME_UNSAFE' ? '路径或日志不安全，请检查链接、特殊文件和未结束的写入。'
        : error.code === 'TASK_STORE_REQUIRED' ? '找不到有效的版本 4 任务库，请核对目录和版本。'
        : '无法核实任务库结构，请检查权限、完整性和程序版本。'
      add('taskHome', 'error', message + '未初始化或迁移数据。')
    }
  }
  return { ok: !checks.some(item => item.status === 'error'), checks }
}

export async function runDoctorCommand(args) {
  let options
  try {
    const { values, tokens } = parseArgs({ args, strict: true, tokens: true, allowPositionals: false,
      options: { home: { type: 'string' }, installed: { type: 'boolean' },
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
    const names = tokens.filter(t => t.kind === 'option').map(t => t.name)
    if (new Set(names).size !== names.length || (values.home !== undefined && (values.installed || !values.home.trim()))) {
      throw new Error()
    }
    options = values
  } catch {
    const message = '参数无效，请用 bot doctor --help 查看用法。'
    console.error(args.includes('--json') ? JSON.stringify({ ok: false, error: 'INVALID_ARGUMENT',
      checks: [{ id: 'arguments', status: 'error', message }] }) : message)
    process.exitCode = 2
    return
  }
  if (options.help) return console.log(options.json ? JSON.stringify({ ok: true, checks: [], help }) : help)
  const result = await diagnose(options)
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else {
    const labels = { ok: '通过', warning: '提示', error: '失败' }
    console.log(['bot · 本机只读诊断', ...result.checks.map(c => labels[c.status] + '  ' + c.message)].join('\n'))
  }
  if (!result.ok) process.exitCode = 2
}
