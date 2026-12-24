import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { id, text, write } from './store.mjs'
import { contains, pathKey } from './workspace.mjs'

function candidates(db, site, exact) {
  const key = pathKey(site.root)
  const places = db.prepare('SELECT * FROM locations').all()
  const matches = places.filter(loc => exact ? loc.folder === key : contains(loc.folder, key))
  const closest = Math.max(...matches.map(loc => loc.folder.length))
  const sameRepo = site.repository && !exact ? places.filter(loc => loc.repository === site.repository) : []
  const chosen = matches.length ? matches.filter(loc => loc.folder.length === closest) : sameRepo
  const tags = new Set(chosen.map(loc => loc.project))
  // Older releases sometimes recorded only the enclosing worktree. The
  // original project root still identifies the existing history exactly.
  if (exact) {
    for (const row of db.prepare('SELECT tag,root FROM projects').all()) {
      if (pathKey(row.root) === key) tags.add(row.tag)
    }
  }
  return [...tags].map(tag => db.prepare('SELECT * FROM projects WHERE tag = ?').get(tag))
}

// Re-registration needs an explicit decision. A folder name or a Git remote
// alone is insufficient evidence that two T3 projects share their memory.
function selectProject(db, site, options) {
  const { separate, reuse, exact } = options
  if (separate && reuse) throw new Error('新建项目标签和接回旧标签只能选择一项')
  if ((separate || reuse) && !site.identity) throw new Error('请在目标 T3 对话执行，或明确指定 --project-id')
  let registered = site.identity && db.prepare('SELECT * FROM projects WHERE identity = ?').get(site.identity)
  if (registered && site.managed && pathKey(registered.root) !== pathKey(site.root)) {
    // Siblings can share their parent's T3 id and Git metadata. Only actual
    // linked repository roots can use the same binding at a different path.
    const linked = site.repository && existsSync(path.join(site.root, '.git')) &&
      existsSync(path.join(registered.root, '.git')) &&
      db.prepare('SELECT 1 FROM locations WHERE project=? AND repository=?').get(registered.tag, site.repository)
    if (!linked) {
      if (separate || reuse) throw new Error('当前 T3 标识属于另一项目，请在子项目自己的 T3 对话中选择标签')
      registered = null
      site = { ...site, identity: null }
    }
  }
  if (registered) {
    if (reuse && reuse !== registered.tag) throw new Error('当前 T3 项目已有其他标签，请先核实项目归属')
    return registered
  }
  // A separately registered nested T3 project has its own memory. Directory
  // containment matters for writer exclusion, not for inheriting a T3 identity.
  const matches = candidates(db, site, exact || site.managed || Boolean(site.identity))
  if (reuse) {
    const previous = db.prepare('SELECT * FROM projects WHERE tag = ?').get(reuse)
    if (!previous) throw new Error('指定的原项目标签不存在')
    const active = db.prepare("SELECT 1 FROM requests WHERE project = ? AND state IN ('queued','active','waiting')").get(reuse)
    if (active) throw new Error('旧项目仍有未结束的需求，请先核实并完成移交')
    db.prepare('UPDATE projects SET identity = ?, root = ? WHERE tag = ?').run(site.identity, site.root, reuse)
    db.prepare('DELETE FROM locations WHERE project = ?').run(reuse)
    return { ...previous, identity: site.identity, root: site.root }
  }
  if (!separate && matches.length) {
    const [match] = matches
    if (matches.length === 1 && !site.identity) return match
    if (matches.length === 1 && !match.identity) {
      db.prepare('UPDATE projects SET identity = ? WHERE tag = ?').run(site.identity, match.tag)
      return { ...match, identity: site.identity }
    }
    const tags = matches.map(p => p.tag).join('、')
    if (!site.identity) throw new Error(`目录对应多个项目标签，请在所属 T3 对话中运行或指定 --project-id。标签 ${tags}`)
    throw new Error(`检测到新的 T3 登记，需由用户选择 bind --new 或 bind --reuse 原标签。原标签 ${tags}`)
  }
  const project = { tag: id(), identity: site.identity, root: site.root, overview: '' }
  db.prepare('INSERT INTO projects (tag,identity,root,created) VALUES (?,?,?,?)')
    .run(project.tag, project.identity, project.root, new Date().toISOString())
  return project
}

export function identify(db, site, options = {}) {
  return write(db, () => identifyInTransaction(db, site, options))
}

export function identifyInTransaction(db, site, options = {}) {
  if (!db.isTransaction) throw new Error('关联项目需要事务')
  const project = selectProject(db, site, options)
  const location = site.worktree && contains(site.worktree, site.root) ? site.worktree : site.root
  // Avoid filling the registry with every subdirectory visited by a thread.
  if (!contains(project.root, location) || pathKey(project.root) === pathKey(location)) {
    db.prepare(`INSERT INTO locations (project,folder,repository) VALUES (?,?,?)
      ON CONFLICT(project,folder) DO UPDATE SET repository = excluded.repository`)
      .run(project.tag, pathKey(location), site.repository)
  }
  return { tag: project.tag, root: project.root, overview: project.overview, here: site.root }
}

export function setOverview(db, project, overview) {
  const value = text(overview, '项目概况', 1500)
  db.prepare('UPDATE projects SET overview = ? WHERE tag = ?').run(value, project.tag)
  return { project: project.tag, overview: value }
}

const originalInstructions = [
  '## 动态开发协作',
  '',
  '仅适用于 T3 Code 的用户主对话。子智能体和委派任务只做收到的工作，沿用主控的写入权，跳过本节。',
  '开发任务先运行 `dynamic-dev context` 和 `dynamic-dev guide`。目标明确且用户要求动手时，按指引自主分工，按需调用子智能体，重大风险或证据薄弱时安排独立审查。',
  '写入前用 `dynamic-dev start` 取得写入权。跟进至验收，核实写入者停止后释放，按项目证据复盘。',
]
const instructions = [...originalInstructions,
  '首次分工、阶段变化或交接时，主控用 `dynamic-dev report` 更新面板上的实际成员、当前步骤和下一位接手者。',
]

export function changeBlock(original, enable, created = false) {
  return changeSection(original, enable, created, 't3-dynamic-dev', instructions, originalInstructions)
}

export function changeSection(original, enable, created, name, lines, prior = lines) {
  const marker = `<!-- ${name}:start`
  const end = `<!-- ${name}:end -->`
  const start = original.indexOf(marker)
  const stop = original.indexOf(end)
  if (start === -1 && stop === -1) {
    if (!enable) return original
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    const pad = original && !original.endsWith('\n') ? eol : ''
    return original + pad + [
      `${marker} pad=${pad.length} created=${Number(created)} -->`,
      ...lines, end, '',
    ].join(eol)
  }
  const match = /^ pad=([012]) created=([01]) -->/.exec(original.slice(start + marker.length))
  if (!match || stop <= start || original.lastIndexOf(marker) !== start || original.lastIndexOf(end) !== stop) {
    throw new Error('项目指令标记不完整或重复，请先检查 AGENTS.md')
  }
  const bodyStart = start + marker.length + match[0].length
  const body = original.slice(bodyStart, stop).replaceAll('\r\n', '\n')
  const current = body === '\n' + lines.join('\n') + '\n'
  if (!current && body !== '\n' + prior.join('\n') + '\n') {
    throw new Error('入口段落已经被编辑，请先检查其中的自定义内容')
  }
  if (enable) {
    if (current) return original
    const eol = original.includes('\r\n') ? '\r\n' : '\n'
    return original.slice(0, bodyStart) + eol + lines.join(eol) + eol + original.slice(stop)
  }
  const before = original.slice(0, start)
  const after = original.slice(stop + end.length).replace(/^\r?\n/, '')
  const pad = ['', '\n', '\r\n'][Number(match[1])]
  const prefix = !after && pad && before.endsWith(pad) ? before.slice(0, -pad.length) : before
  const result = prefix + after
  return result === '' && match[2] === '1' ? null : result
}

function readInstructions(file) {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile()) throw new Error('AGENTS.md 需要是普通文件')
    const bytes = readFileSync(file)
    const content = bytes.toString('utf8')
    if (content.includes('\0') || !Buffer.from(content).equals(bytes)) throw new Error('请先确认 AGENTS.md 的 UTF-8 编码')
    return { content, mode: stat.mode }
  } catch (error) {
    if (error.code === 'ENOENT') return { content: '', mode: null }
    throw error
  }
}

export function configure(root, enable) {
  return configureInstructions(path.join(root, 'AGENTS.md'), enable, changeBlock)
}

export function configureInstructions(file, enable, transform) {
  const before = readInstructions(file)
  const updated = transform(before.content, enable, before.mode === null)
  if (updated === before.content) return { file, enabled: enable, changed: false }
  const temporary = file + '.' + id() + '.tmp'
  try {
    if (updated !== null) writeFileSync(temporary, updated, { flag: 'wx', mode: before.mode ?? 0o644 })
    const now = readInstructions(file)
    if (now.content !== before.content || now.mode !== before.mode) throw new Error('项目指令刚刚发生变化，请重新核对')
    if (updated === null) unlinkSync(file)
    else renameSync(temporary, file)
  } finally {
    try { unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return { file, enabled: enable, changed: true }
}
