import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { createPanelReader } from './board.mjs'
import { dataHome } from './store.mjs'
import { threadStatus } from './workspace.mjs'
import { openTaskHome } from './task-store.mjs'

const viewerId = process.env.DYNAMIC_DEV_PANEL_USER
const selected = process.env.DYNAMIC_DEV_PANEL_TAG
const root = process.env.DYNAMIC_DEV_ROOT
const restricted = Boolean(viewerId || selected)
if (restricted && (!viewerId || !selected || !root)) throw new Error('任务面板缺少完整的项目绑定。')
const db = restricted ? openTaskHome(dataHome(), { readOnly: true })
  : new DatabaseSync(path.join(dataHome(), 'state.sqlite'), { readOnly: true, timeout: 3000 })
const reader = createPanelReader(db, { readThread: threadStatus })

function current(query) {
  // A scoped window cannot select a different project through WebView messages.
  const options = restricted ? { selected, root, viewerId } : {
    selected: query.selected,
    root: query.root || process.env.DYNAMIC_DEV_ROOT,
    projectId: query.root ? query.projectId : process.env.DYNAMIC_DEV_PROJECT,
  }
  const canReadHost = !restricted || process.env.DYNAMIC_DEV_PANEL_HOST === '1'
  return reader.render(options, query.sequence, canReadHost)
}

const input = createInterface({ input: process.stdin })
input.on('line', line => {
  try {
    const query = JSON.parse(line)
    if (!query || typeof query !== 'object' || Array.isArray(query) ||
        (query.sequence !== undefined && !Number.isSafeInteger(query.sequence))) {
      throw new TypeError('面板刷新请求无效。')
    }
    process.stdout.write(current(query) + '\n')
  } catch {
    process.stdout.write(JSON.stringify({ error: '无法读取本机进度，正在重试。' }) + '\n')
  }
})
input.on('close', () => {
  reader.close()
  db.close()
})
