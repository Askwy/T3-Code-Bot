import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { board } from './board.mjs'
import { dataHome } from './store.mjs'
import { folder, workspace } from './workspace.mjs'

const directory = fileURLToPath(new URL('../panel/', import.meta.url))

export function snapshot(data, demo = false) {
  const view = readFileSync(path.join(directory, 'view.html'), 'utf8')
  // A saved view must not embed the other projects or local root paths.
  const projects = data.projects.filter(project => project.id === data.selected)
    .map(({ id, name }) => ({ id, name }))
  const payload = JSON.stringify({ data: demo ? null : { ...data, projects }, demo, time: new Date().toISOString() })
    .replaceAll('<', '\\u003c')
  return view.replace('<!--INITIAL-->', () => payload)
}

export async function openPanel(db, options) {
  const root = folder(options.root || '.')
  let projectId = options.projectId
  if (!projectId && process.env.T3CODE_THREAD_ID && !options.root) {
    try {
      const site = workspace(root)
      if (site.identity) projectId = JSON.parse(site.identity)[1]
    } catch {
      // A local panel can still be used when T3 itself is offline.
    }
  }
  if (options.snapshot || options.json) {
    if (options.json && (options.demo || options.snapshot)) throw new Error('--json 只输出本机的实际数据')
    const { data } = board(db, { root, projectId, exportOnly: Boolean(options.snapshot && !options.demo) })
    if (options.json) return data
    const target = path.resolve(options.snapshot)
    if (!/\.html?$/i.test(target)) throw new Error('快照文件请使用 .html 扩展名')
    writeFileSync(target, snapshot(data, options.demo), { flag: 'wx' })
    return { file: target, mode: options.demo ? 'demo' : 'snapshot' }
  }
  const executable = path.join(directory, 'DynamicDevPanel.exe')
  if (!existsSync(executable)) throw new Error('请先用 Install-DynamicDev.ps1 安装桌面面板，再运行 dynamic-dev panel')
  if (options.home && (!options.userId || !options.tag)) throw new Error('请在当前用户已登记的项目中打开任务面板。')
  const target = options.tag ?? board(db, { root, projectId }).data.selected
  const child = spawn(executable, [], {
    cwd: directory, detached: true, stdio: 'ignore',
    env: {
      ...process.env, DYNAMIC_DEV_HOME: options.home ? path.resolve(options.home) : dataHome(), DYNAMIC_DEV_NODE: process.execPath,
      DYNAMIC_DEV_ROOT: root, DYNAMIC_DEV_PROJECT: projectId ?? '',
      DYNAMIC_DEV_PANEL_USER: options.userId ?? '', DYNAMIC_DEV_PANEL_TAG: options.userId ? target : '',
      DYNAMIC_DEV_PANEL_HOST: options.liveAllowed === true ? '1' : '0',
      DYNAMIC_DEV_FOCUS: JSON.stringify({
        type: 'focus', demo: !!options.demo, project: target, request: options.requestId ?? null,
        root, projectId: projectId ?? null,
      }),
    },
  })
  await once(child, 'spawn')
  child.unref()
  return options.demo ? '已打开协作面板示例。' : '已打开动态协作面板。'
}
