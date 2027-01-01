import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { checkArtifactBytes } from './artifacts.mjs'
import { checkClean, checkPath, git, gitEnvironment, gitFlags, repository, safeName } from './parallel-git.mjs'
import { fail, fingerprint } from './task-store.mjs'

function requireSafe(value, message = '主目录、分支或整合版本不符，请保留现场并重新核对。') {
  if (!value) fail('MERGE_UNSAFE', message)
}

function physical(name) {
  const info = fs.lstatSync(name, { bigint: true })
  requireSafe(!info.isSymbolicLink())
  return [name, String(info.dev), String(info.ino), String(info.birthtimeNs)]
}

// Never store a raw host path in the integration ticket. A replacement
// repository at the same location or a branch switch invalidates approval.
export function mergeTarget(root) {
  const repo = repository(root)
  const branch = git(root, ['symbolic-ref', '--no-recurse', '-q', 'HEAD'], true)
  if (!branch.ok) return null
  const ref = branch.text.trimEnd()
  requireSafe(/^refs\/heads\/[^\s\p{C}]+$/u.test(ref))
  git(root, ['check-ref-format', ref])
  return { ref, identity: fingerprint([root, repo.common, repo.admin].map(physical)) }
}

function locks(repo, ref) {
  return [path.join(repo.admin, 'HEAD.lock'), path.join(repo.common, ref + '.lock')]
}

function checkTarget(root, target, head, locked) {
  const repo = repository(root)
  requireSafe(target && repo.head === head && isDeepStrictEqual(mergeTarget(root), target))
  requireSafe(locks(repo, target.ref).every(file => fs.existsSync(file) === locked),
    '无法核实分支锁，保留当前内容，请在其他 Git 操作结束后检查。')
  return repo
}

function checkBytes(root, files, revision, unchangedBytes = null) {
  let total = unchangedBytes ?? 0
  const projecting = unchangedBytes !== null
  // Status can hide modified content behind a clean filter or line-ending
  // conversion. Compare affected files with the bytes Git would check out.
  const names = files.map(safeName)
  requireSafe(names.length > 0 && names.length <= 256 &&
    names.every(name => !/(^|\/)(?:\.gitmodules|\.gitattributes)$/i.test(name)),
  '自动整合不能修改 Git 属性或子模块配置。')
  const attrs = git(root, ['check-attr', '--source=' + revision, '--stdin', '-z',
    'filter', 'ident', 'working-tree-encoding'], false, names.join('\0') + '\0').text.split('\0')
  requireSafe(attrs.length === names.length * 9 + 1 &&
    attrs.every((s, i) => i % 3 !== 2 || s === 'unset' || s === 'unspecified'),
  '成果文件含自定义转换规则，请人工核对原始内容。')
  const entries = git(root, ['ls-tree', '-r', '-z', revision]).text.split('\0')
  const tracked = new Set(entries.filter(Boolean).map(s => s.slice(s.indexOf('\t') + 1)))
  for (const name of names) {
    if (!projecting) requireSafe(tracked.has(name) === checkPath(root, name), '工作区有同名内容或缺少预期文件，已停止整合。')
    if (!tracked.has(name)) continue
    const content = spawnSync('git', [...gitFlags, 'cat-file', '--filters', '--path=' + name, revision + ':' + name],
      { cwd: root, env: gitEnvironment(), windowsHide: true, timeout: 5000, maxBuffer: 17 * 1024 * 1024 })
    if (content.error?.code === 'ENOBUFS') fail('ARTIFACT_TOO_LARGE', '整合后的单个文件超过 16 MiB。')
    requireSafe(content.status === 0 && !content.error, '无法核实检出时的文件内容。')
    total += content.stdout.length
    checkArtifactBytes(content.stdout.length, total)
    if (projecting) continue
    const file = path.join(root, name)
    const stat = fs.lstatSync(file)
    requireSafe(stat.isFile() && stat.size === content.stdout.length && fs.readFileSync(file).equals(content.stdout),
      '工作区文件字节与检出版本不同，请先保留和核对用户修改。')
  }
}

export function verifyMergeState(root, ticket, applied, locked = false) {
  const head = applied ? ticket.commit : ticket.base
  const repo = checkTarget(root, ticket.target, head, locked)
  checkClean(repo, () => requireSafe(false, '存在未提交、未跟踪文件或未结束的 Git 操作。'))
  if (applied) requireSafe(git(root, ['rev-parse', 'HEAD^{tree}']).text.trim() === ticket.tree)
  checkBytes(root, ticket.files, head)
  if (!applied && locked) checkBytes(root, ticket.files, ticket.tree, ticket.unchangedBytes)
  checkTarget(root, ticket.target, head, locked)
}

const install = ['read-tree', '-m', '-u', '--no-recurse-submodules']

export function checkMergeIdle(root, pending) {
  const repo = repository(root)
  requireSafe(locks(repo, pending.target.ref).every(file => !fs.existsSync(file)) &&
    !fs.existsSync(path.join(repo.admin, 'index.lock')), 'Git 仍持有整合锁，暂不可移交。')
}

export function prepareCommit(root, ticket) {
  verifyMergeState(root, ticket, false)
  checkBytes(root, ticket.files, ticket.tree, ticket.unchangedBytes)
  git(root, [...install, '-n', ticket.base, ticket.tree])
  // Only the reviewed tree crosses the boundary. Worktree histories, including
  // unreviewed intermediate files, stay on their own branches.
  const commit = git(root, ['commit-tree', ticket.tree, '-p', ticket.base,
    '-m', 'Integrate verified worktrees via T3 Code Bot', '-m', 'Preview: ' + ticket.tree]).text.trim()
  requireSafe(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit))
  return commit
}

// update-ref prepares a compare-and-swap on the named branch. The files ref
// backend also locks HEAD when that branch is checked out. Refuse a different
// backend or an intervening checkout before touching the worktree. read-tree
// uses a two-tree merge without --reset or --exclude-per-directory, so Git
// refuses overlapping local files, including ignored files at added paths.
export async function advanceCheckout(root, ticket, recheck) {
  const { target, base, commit, tree, files } = ticket
  checkTarget(root, target, base, false)
  const child = spawn('git', [...gitFlags, 'update-ref', '-m', 'bot: integrate reviewed tree', '--stdin'],
    { cwd: root, env: gitEnvironment(), windowsHide: true, timeout: 90000, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(child, 'close').catch(() => [-1])
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  child.stdin.on('error', () => {}) // Exit status and protocol acknowledgments are checked below.
  let prepared = false, committed = false
  try {
    child.stdin.write(['start', 'option no-deref', 'update ' + target.ref + ' ' + commit + ' ' + base, 'prepare', ''].join('\n'))
    for await (const line of lines) {
      if (line === 'prepare: ok' && !prepared) {
        prepared = true
        recheck()
        verifyMergeState(root, ticket, false, true)
        git(root, [...install, base, commit])
        checkTarget(root, target, base, true)
        requireSafe(git(root, ['write-tree']).text.trim() === tree)
        git(root, ['diff-files', '--quiet', '--no-ext-diff', '--'])
        requireSafe(!git(root, ['ls-files', '--others', '-z', '--exclude-standard']).text)
        checkBytes(root, files, commit)
        checkTarget(root, target, base, true)
        child.stdin.end('commit\n')
      } else if (line === 'commit: ok') committed = true
    }
    const [exit] = await closed
    requireSafe(exit === 0 && prepared && committed, '分支更新未确认，请先查原操作，不要重试写入。')
  } finally {
    if (!child.stdin.writableEnded) child.stdin.end('abort\n')
    lines.close()
    await closed
  }
  verifyMergeState(root, ticket, true)
}
