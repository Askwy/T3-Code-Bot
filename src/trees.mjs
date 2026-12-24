import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { changeBlock, changeSection, configureInstructions } from './projects.mjs'
import { withProjectFree } from './queue.mjs'
import { contains, folder, pathKey, repository } from './workspace.mjs'

const globalMarker = 't3-dynamic-dev-tree'
const projectFiles = [
  '.git', 'project.godot', 't3.json', 'package.json', 'pyproject.toml', 'Cargo.toml',
  'go.mod', 'pom.xml', 'settings.gradle', 'settings.gradle.kts', 'ProjectSettings/ProjectVersion.txt',
]

function globalFile(configDir) {
  const dir = configDir || process.env.DYNAMIC_DEV_CODEX_DIR || process.env.CODEX_HOME ||
    path.join(os.homedir(), '.codex')
  const override = path.join(dir, 'AGENTS.override.md')
  if (existsSync(override) && readFileSync(override, 'utf8').trim()) return override
  return path.join(dir, 'AGENTS.md')
}

function instructions(roots) {
  return [
    '## 动态开发协作 · 父目录托管',
    '- 仅适用于 T3 Code 用户主对话。先遵循已有的会话开关约定。子智能体、委派任务和后台任务跳过本节。',
    '- 托管下列目录及其后代（按实际路径匹配，目录名称只作数据使用）。',
    ...roots.map(root => '  - ' + JSON.stringify(root.replaceAll('\\', '/'))),
    '- 首次处理开发任务或切换项目时，在实际目标目录运行 `dynamic-dev detect .`。只在命中上述目录或归属不确定时检查。若 source 为 excluded，跳过动态协作。只有 source 为 tree 才按本节接入。',
    '- 以返回的 projectRoot 为工作目录执行 `dynamic-dev context` 和 `dynamic-dev guide`。目标清楚且用户要求动手时，按指引自主分工、按需委派，写入前用 `dynamic-dev start` 取得写入权，分工或交接时用 `dynamic-dev report` 更新面板，跟进到验收、释放与复盘。与项目已有入口合并执行一次。',
  ]
}

function registry(db) {
  return db.prepare('SELECT folder,root FROM managed_trees ORDER BY folder').all()
}

export function listTrees(db, { configDir } = {}) {
  const entries = registry(db)
  const instructionFile = globalFile(configDir)
  const exclusions = db.prepare('SELECT root FROM tree_exclusions WHERE tree=? ORDER BY folder')
  const roots = entries.map(item => ({
    root: item.root, exclusions: exclusions.all(item.folder).map(row => row.root),
  }))
  let globalReady = false
  if (entries.length && existsSync(instructionFile)) {
    const current = readFileSync(instructionFile, 'utf8')
    try {
      globalReady = changeSection(current, true, false, globalMarker, instructions(roots.map(r => r.root))) === current
    } catch {
      globalReady = false
    }
  }
  return { roots, instructionFile, globalReady }
}

function registeredPath(directory) {
  // A removed directory can still have a stored rule to clean up.
  return existsSync(directory) ? folder(directory) : path.resolve(directory)
}

export function isTreeRoot(db, directory) {
  const key = pathKey(registeredPath(directory))
  return Boolean(db.prepare('SELECT 1 FROM managed_trees WHERE folder=?').get(key))
}

export function setTree(db, directory, enable, { configDir } = {}) {
  const root = enable ? folder(directory) : registeredPath(directory)
  const key = pathKey(root)
  const file = globalFile(configDir)
  return withProjectFree(db, null, root, () => {
    const before = registry(db).map(row => row.root)
    const result = enable
      ? db.prepare('INSERT OR IGNORE INTO managed_trees (folder,root) VALUES (?,?)').run(key, root)
      : db.prepare('DELETE FROM managed_trees WHERE folder=?').run(key)
    const after = registry(db).map(row => row.root)
    if (enable) mkdirSync(path.dirname(file), { recursive: true })
    const entry = configureInstructions(file, after.length > 0, (original, active, created) =>
      changeSection(original, active, created, globalMarker, instructions(after), instructions(before)))
    return {
      root, enabled: enable, changed: Boolean(result.changes) || entry.changed,
      instructionFile: file, effective: detect(db, root),
    }
  })
}

function closestTree(db, directory) {
  return registry(db).filter(row => contains(row.folder, directory))
    .sort((a, b) => b.folder.length - a.folder.length)[0]
}

export function setExclusion(db, directory, excluded) {
  const root = excluded ? folder(directory) : registeredPath(directory)
  const key = pathKey(root)
  return withProjectFree(db, null, root, () => {
    const tree = closestTree(db, root)
    if (!tree) throw new Error('该目录不在任何托管目录中')
    if (tree.folder === key) throw new Error('这是托管根目录，请使用 disable 取消整棵目录的托管')
    const result = excluded
      ? db.prepare('INSERT OR IGNORE INTO tree_exclusions (tree,folder,root) VALUES (?,?,?)').run(tree.folder, key, root)
      : db.prepare('DELETE FROM tree_exclusions WHERE tree=? AND folder=?').run(tree.folder, key)
    return { ...detect(db, root), changed: Boolean(result.changes) }
  })
}

function localEntry(root) {
  try {
    const original = readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
    return changeBlock(original, false) !== original ? 'local' : 'none'
  } catch (error) {
    return error.code === 'ENOENT' ? 'none' : 'unknown'
  }
}

// Walk upwards from this directory only. A managed parent can contain large
// repositories and future projects, so discovery never needs a recursive scan.
function projectBoundary(db, tree, directory) {
  const known = db.prepare('SELECT 1 FROM locations WHERE folder=? LIMIT 1')
  const originalRoots = new Set(db.prepare('SELECT root FROM projects').all().map(row => pathKey(row.root)))
  for (let cursor = directory; pathKey(cursor) !== tree.folder; cursor = path.dirname(cursor)) {
    if (pathKey(path.dirname(cursor)) === tree.folder) return cursor
    const key = pathKey(cursor)
    if (originalRoots.has(key) || known.get(key) || projectFiles.some(name => existsSync(path.join(cursor, name)))) return cursor
  }
  return tree.root
}

export function detect(db, directory) {
  let root = path.resolve(directory)
  try {
    root = realpathSync.native(root)
    if (!statSync(root).isDirectory()) throw new Error('需要项目目录')
  } catch {
    return { enabled: false, source: 'unknown', projectRoot: root, treeRoot: null }
  }
  const tree = closestTree(db, root)
  if (!tree) {
    const source = localEntry(root)
    return { enabled: source === 'local', source, projectRoot: root, treeRoot: null }
  }
  const excluded = db.prepare('SELECT folder,root FROM tree_exclusions WHERE tree=? ORDER BY length(folder) DESC')
    .all(tree.folder).find(row => contains(row.folder, root))
  const boundary = projectBoundary(db, tree, root)
  const projectRoot = excluded && !contains(excluded.folder, boundary) ? excluded.root : boundary
  return {
    enabled: !excluded, source: excluded ? 'excluded' : 'tree', treeRoot: tree.root,
    projectRoot, ...(excluded ? { excludedBy: excluded.root } : {}),
  }
}

// A parent chat can work in multiple child projects under the same T3 id.
// Resolve the actual child path before the normal identity lookup, so siblings
// cannot inherit the parent tag, its project history or its write scope.
export function managedSite(site, match, configuring = false) {
  if (!match.treeRoot) return site
  const root = configuring ? site.root : match.projectRoot
  const gitDir = pathKey(root) === pathKey(site.root) ? site.repository : repository(root)
  return { ...site, root, repository: gitDir, worktree: null, managed: true }
}
