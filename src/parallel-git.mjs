import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { normalizePaths } from './artifacts.mjs'

const windows = process.platform === 'win32'
const key = name => windows ? name.toLowerCase() : name
const inside = (dir, name) => name === dir || name.startsWith(dir + '/')
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const label = value => typeof value === 'string' && value.trim() && value.length <= 300 &&
  value.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value)

function requireValid(ok, message = '并行任务的身份、范围或完整提交号无效。') {
  if (!ok) throw new Error(message)
}

export function gitEnvironment() {
  // In particular, never inherit an enclosing Git process's repository or index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

export const gitFlags = [
    '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'submodule.recurse=false', '-c', 'core.untrackedCache=false',
]

export function git(cwd, args, allowOne = false, input) {
  const result = spawnSync('git', [...gitFlags, ...args],
    { cwd, env: gitEnvironment(), input, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 })
  requireValid(!result.error && (result.status === 0 || (allowOne && result.status === 1)),
    '无法核对 Git 仓库、提交或预合并结果，请检查本机 Git 和工作区。')
  return { ok: result.status === 0, text: new TextDecoder('utf-8', { fatal: true }).decode(result.stdout) }
}

function directory(root) {
  const message = '请指定本机 Git 项目的真实绝对路径，不可使用子目录或链接。'
  requireValid(typeof root === 'string' && root.isWellFormed() && !/[\0\r\n]/.test(root) &&
    !root.split(/[\\/]/).some(part => part === '..' || part === '.') &&
    path.isAbsolute(root) && (!windows || /^[a-z]:[\\/]/i.test(root)), message)
  const dir = path.resolve(root)
  requireValid(dir !== path.parse(dir).root && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
    key(fs.realpathSync.native(dir)) === key(dir), message)
  const marker = fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })
  requireValid(marker?.isDirectory() || (marker?.isFile() && marker.nlink === 1), message)
  return dir
}

export function repository(root) {
  const dir = directory(root)
  const [top, common, admin, head] = git(dir, ['rev-parse', '--path-format=absolute',
    '--show-toplevel', '--git-common-dir', '--absolute-git-dir', '--verify', 'HEAD^{commit}']).text.trimEnd().split(/\r?\n/)
  requireValid(oid(head) && key(path.resolve(top)) === key(dir) &&
    [common, admin, path.join(common, 'objects')].every(name =>
      key(fs.realpathSync.native(name)) === key(path.resolve(name))),
    '无法核实 Git 工作区的根目录和基线提交。')
  return { dir, common: key(path.resolve(common)), admin: key(path.resolve(admin)), head }
}

export function gitBaseline(root) {
  return repository(root).head
}

// Fingerprint the checkout and Git administrative directory, not just a
// location that may be reused after worktree removal.
export function checkoutIdentity(root, worktree) {
  const main = repository(root)
  const dir = directory(worktree)
  const listed = git(main.dir, ['worktree', 'list', '--porcelain', '-z']).text.split('\0\0')
  requireValid(listed.some(row => row.startsWith('worktree ') &&
    key(path.resolve(row.split('\0', 1)[0].slice(9))) === key(dir)), '请核实已登记的工作树。')
  const repo = repository(dir)
  requireValid(repo.common === main.common && repo.admin !== main.admin &&
    !key(dir + path.sep).startsWith(key(main.dir + path.sep)) &&
    !key(main.dir + path.sep).startsWith(key(dir + path.sep)), '请核实同仓库的独立工作树。')
  const back = fs.readFileSync(path.join(repo.admin, 'gitdir'), 'utf8').trimEnd()
  requireValid(key(path.resolve(repo.admin, back)) === key(path.join(dir, '.git')), '工作树反向绑定不一致。')
  const identity = [dir, repo.admin, path.join(dir, '.git')].map(file => {
    const stat = fs.lstatSync(file, { bigint: true })
    return [key(file), String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]
  })
  return { identity, head: repo.head }
}

export function safeName(name) {
  requireValid(normalizePaths([name])[0] === name && !/(^|\/)(?:\.git|git~1)(\/|$)/i.test(name),
    '成果包含不安全的 Git 路径。')
  return name
}

export function checkPath(root, name) {
  let target = root
  for (const part of name.split('/')) {
    target = path.join(target, part)
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat) return false
    requireValid((stat.isDirectory() || (stat.isFile() && stat.nlink === 1)) &&
      key(fs.realpathSync.native(target)) === key(target), '成果和写入范围不可包含链接或特殊文件。')
  }
  return true
}

function diff(dir, base, target) {
  // Both ends of a rename must be in scope. Inspect object modes even on
  // Windows, where Git can check a symlink out as an ordinary text file.
  const fields = git(dir, ['diff-tree', '--no-commit-id', '-r', '--raw', '-z', '--no-renames',
    '--no-ext-diff', '--no-textconv', base, target, '--']).text.split('\0')
  const files = []
  for (let i = 0; i < fields.length - 1; i += 2) {
    requireValid(/^:(000000|100644|100755) (000000|100644|100755) /.test(fields[i]),
      '变更包含符号链接、子模块或特殊文件，须人工核对。')
    files.push({ name: safeName(fields[i + 1]), added: fields[i].startsWith(':000000 ') })
  }
  return files
}

export function checkClean({ dir, admin, worker }, report) {
  if (['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge']
    .some(name => fs.existsSync(path.join(admin, name)))) {
    report('busy', '', [worker], '工作区仍有未结束的 Git 操作。')
  }
  for (const item of git(dir, ['ls-files', '-v', '-z']).text.split('\0')) {
    if (/^[a-zS] /.test(item)) report('index', item.slice(2), [worker], '索引标记可能隐藏本地修改。')
  }
  const args = ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none']
  for (const item of git(dir, args).text.split('\0')) {
    if (item) report(item.startsWith('??') ? 'untracked' : 'dirty', item.slice(3), [worker], '工作区有未提交的文件。')
  }
}

export function inspectIntegration(root, { base, jobs } = {}) {
  requireValid(oid(base) && Array.isArray(jobs) && jobs.length > 0)
  const main = { ...repository(root), worker: '主目录' }
  const listed = git(main.dir, ['worktree', 'list', '--porcelain', '-z']).text.split('\0\0')
    .filter(record => record.startsWith('worktree '))
    .map(record => key(path.resolve(record.split('\0', 1)[0].slice('worktree '.length))))
  const conflicts = [], changes = [], members = []
  const report = (kind, path, workers, message) => conflicts.push({ kind, path, workers, message })
  let tree = base
  for (const job of jobs) {
    requireValid(job && typeof job === 'object')
    const { id, worker, worktree, commit, writes } = job
    requireValid(label(id) && label(worker) && oid(commit) && commit.length === base.length &&
      !members.some(member => member.id === id))
    const scope = normalizePaths(writes).map(safeName)
    const dir = directory(worktree)
    requireValid(listed.includes(key(dir)), '请使用同一仓库登记的独立 Git 工作树。')
    const repo = repository(dir)
    requireValid(repo.common === main.common && [main, ...members].every(other =>
      repo.admin !== other.admin && !key(dir + path.sep).startsWith(key(other.dir + path.sep)) &&
      !key(other.dir + path.sep).startsWith(key(dir + path.sep))), '每项任务须使用同仓库、互不包含的独立工作区。')
    for (const name of scope) {
      checkPath(main.dir, name)
      checkPath(dir, name)
      for (const other of members) {
        const match = other.scope.find(item => inside(key(item), key(name)) || inside(key(name), key(item)))
        if (match) report('overlap', name.length >= match.length ? name : match,
          [other.worker, worker], '写入范围重叠，请指定唯一整合人。')
      }
    }
    members.push({ ...repo, worker, id, scope })
    if (repo.head !== commit) {
      report('head', '', [worker], '工作区当前提交与任务回执不符。')
      continue
    }
    if (!git(dir, ['merge-base', '--is-ancestor', base, commit], true).ok) {
      report('base', '', [worker], '任务提交未基于指定的基线。')
      continue
    }
    const delta = diff(main.dir, base, commit)
    const files = delta.map(file => file.name)
    if (!files.length) report('empty', '', [worker], '相对基线没有可整合的修改。')
    for (const { name, added } of delta) {
      checkPath(dir, name)
      if (checkPath(main.dir, name) && added && main.head === base) {
        report('occupied', name, ['主目录', worker], '主目录已有同名内容，请先核对用户文件。')
      }
      if (!scope.some(parent => job.exact ? parent === name : inside(parent, name))) {
        report('scope', name, [worker], '变更超出任务写入范围。')
      }
    }
    changes.push({ id, worker, commit, files })
    // merge-tree writes only unreferenced objects. A blocked plan should still
    // report real Git conflicts, even when the user has local changes (W01).
    const result = git(main.dir, ['merge-tree', '--write-tree', '--merge-base=' + base,
      '--name-only', '-z', '--no-messages', tree, commit], true)
    const [next, ...paths] = result.text.split('\0')
    requireValid(oid(next), '无法核对预合并树。')
    if (result.ok) tree = next
    else {
      const names = paths.filter(Boolean)
      for (const name of names.length ? names : ['']) {
        const owners = changes.filter(change => change.files.includes(name)).map(change => change.worker)
        report('merge', name, owners.length > 1 ? owners : changes.map(change => change.worker), 'Git 预合并冲突。')
      }
    }
  }
  const planned = [...new Set(changes.flatMap(change => change.files))].sort()
  if (!conflicts.length) {
    const actual = diff(main.dir, base, tree).map(file => file.name).sort()
    if (JSON.stringify(actual) !== JSON.stringify(planned)) {
      report('scope', '', members.map(item => item.worker), '预合并后的文件清单有变化，请人工核对。')
    }
  }
  for (const repo of [main, ...members]) {
    checkClean(repo, report)
    const now = repository(repo.dir)
    if (now.admin !== repo.admin || now.common !== repo.common || now.head !== repo.head ||
        (repo === main && repo.head !== base)) {
      report('head', '', [repo.worker], '工作区提交已发生变化，请重新核对。')
    }
  }
  const ready = conflicts.length === 0
  return { ready, base, tree: ready ? tree : null, files: planned, changes, conflicts }
}

export function previewBaseMatches(root, base) {
  const repo = repository(root)
  if (repo.head !== base) return false
  let clean = true
  checkClean(repo, () => { clean = false })
  return clean && gitBaseline(root) === base
}

export function matchesIntegration(root, tree, base) {
  if (!oid(tree)) return false
  try {
    const repo = repository(root)
    if (base !== undefined && (!oid(base) || !git(repo.dir, ['merge-base', '--is-ancestor', base, repo.head], true).ok)) return false
    let clean = true
    checkClean(repo, () => { clean = false })
    return clean && git(repo.dir, ['rev-parse', '--verify', repo.head + '^{tree}']).text.trim() === tree &&
      gitBaseline(root) === repo.head
  } catch {
    return false
  }
}
