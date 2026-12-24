import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { threadScope } from '../src/workspace.mjs'

test('从临时聊天切换到其他项目目录时不携带原工作目录的 T3 身份', () => {
  const scratch = path.resolve('scratch-chat')
  const target = path.resolve('projects', 'game')
  assert.equal(threadScope(target, target, scratch), false)
  assert.equal(threadScope(target, scratch, target), false)
  assert.equal(threadScope(target, path.join(target, 'src'), target), true)
  assert.equal(threadScope(target, target, null), true)
})

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))

function directory(...parts) {
  const target = path.join(...parts)
  mkdirSync(target, { recursive: true })
  return realpathSync.native(target)
}

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const temp = mkdtempSync(path.join(base, 'dynamic-dev-trees-'))
  t.after(() => {
    const resolved = realpathSync.native(temp)
    assert.equal(path.dirname(resolved), base)
    assert.equal(resolved, temp)
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 })
  })
  const tree = directory(temp, '项目 集合')
  const codex = directory(temp, 'codex')
  const file = path.join(codex, 'AGENTS.md')
  const env = {
    ...process.env, DYNAMIC_DEV_HOME: path.join(temp, 'data'), DYNAMIC_DEV_CODEX_DIR: codex,
    T3CODE_HOME: path.join(temp, 't3'), GIT_CEILING_DIRECTORIES: temp,
    GIT_CONFIG_GLOBAL: path.join(temp, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  }
  delete env.T3CODE_THREAD_ID
  delete env.GIT_DIR
  delete env.GIT_COMMON_DIR
  delete env.GIT_WORK_TREE
  // Even if the CLI stops respecting DYNAMIC_DEV_CODEX_DIR, it cannot write
  // outside this fixture. Git needs subprocess access for repository lookup.
  const flags = [
    '--permission', '--allow-child-process', '--allow-fs-read=' + path.dirname(cli),
    '--allow-fs-read=' + temp, '--allow-fs-write=' + temp,
  ]
  function invoke(cwd, ...args) {
    const result = spawnSync(process.execPath, [...flags, cli, ...args], {
      cwd, env, encoding: 'utf8', windowsHide: true, timeout: 20000,
    })
    if (result.error) throw result.error
    return result
  }
  function run(cwd, ...args) {
    const result = invoke(cwd, ...args)
    assert.equal(result.status, 0, args.join(' ') + '\n' + result.stderr)
    return JSON.parse(result.stdout)
  }
  const call = (...args) => run(temp, ...args)
  const detect = target => call('detect', target)
  function reject(reason, ...args) {
    const result = invoke(temp, ...args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, reason)
  }
  return { tree, file, env, run, call, detect, reject }
}

function checkTree(result, treeRoot, projectRoot) {
  assert.equal(result.enabled, true)
  assert.equal(result.source, 'tree')
  assert.equal(result.treeRoot, treeRoot)
  assert.equal(result.projectRoot, projectRoot)
}

function initGit(cwd, env) {
  execFileSync('git', ['init', '--quiet', '--template='], { cwd, env, windowsHide: true })
}

test('托管包含父目录和后来创建的项目，普通子目录沿用一级项目，路径相似的目录不受影响', t => {
  const { tree, call, run, detect } = fixture(t)
  const existing = directory(tree, '现有项目')
  const local = path.join(existing, 'AGENTS.md')
  writeFileSync(local, '原有项目要求')
  const enabled = run(tree, 'enable', '.')
  checkTree(enabled.effective, tree, tree)
  assert.equal(call('enable-tree', tree).changed, false)
  checkTree(detect(tree), tree, tree)
  checkTree(detect(existing), tree, existing)
  const added = directory(tree, '新项目')
  const deep = directory(added, 'src', 'utils')
  checkTree(run(deep, 'detect'), tree, added)
  checkTree(call('detect', '--root', deep), tree, added)
  const outside = detect(directory(tree + '-备份'))
  assert.equal(outside.enabled, false)
  assert.equal(outside.source, 'none')
  assert.equal(outside.treeRoot, null)
  assert.equal(readFileSync(local, 'utf8'), '原有项目要求')
  for (const dir of [tree, added, deep]) assert.equal(existsSync(path.join(dir, 'AGENTS.md')), false)
  assert.equal(run(tree, 'disable', '.').effective.source, 'none')
  assert.equal(detect(added).enabled, false)
  assert.equal(readFileSync(local, 'utf8'), '原有项目要求')
})

test('默认启用和旧命令共用托管清单，重复登记保留子项目排除项', t => {
  const { tree, call, detect, file, reject } = fixture(t)
  const other = directory(tree + ' B')
  const excluded = directory(tree, '子项目')
  call('enable-tree', other)
  call('enable', tree)
  call('exclude', excluded)
  const before = readFileSync(file)
  assert.equal(call('enable', tree).changed, false)
  assert.deepEqual(readFileSync(file), before)
  assert.equal(detect(excluded).source, 'excluded')
  const newProject = directory(other, '新项目')
  checkTree(detect(newProject), other, newProject)
  call('disable', tree)
  assert.deepEqual(call('trees').roots, [{ root: other, exclusions: [] }])
  reject(/--single/, 'enable-tree', other, '--single')
  reject(/--single/, 'trees', '--single')
})

test('单独接入可升级成托管，取消托管保留原入口，旧项目可直接关闭', t => {
  const { tree, call, detect, file, run } = fixture(t)
  const local = path.join(tree, 'AGENTS.md')
  const child = directory(tree, '另一个项目')
  writeFileSync(local, '原始项目指令')
  assert.equal(run(tree, 'enable', '.', '--single').effective.source, 'local')
  assert.equal(existsSync(file), false)
  const before = readFileSync(local)
  assert.equal(detect(child).enabled, false)
  call('enable', tree)
  checkTree(detect(child), tree, child)
  assert.equal(call('disable', tree).effective.source, 'local')
  assert.deepEqual(readFileSync(local), before)
  assert.equal(detect(child).enabled, false)
  call('disable', tree, '--single')
  assert.equal(readFileSync(local, 'utf8'), '原始项目指令')
  call('enable', '--single', tree)
  assert.equal(call('disable', tree).effective.source, 'none')
  assert.equal(readFileSync(local, 'utf8'), '原始项目指令')
})

test('独立 Git、Godot 和 Node 项目按最近的工程标记划分，嵌套托管按最近的根生效', t => {
  const { tree, call, detect, env } = fixture(t)
  const group = directory(tree, '分组')
  const repo = directory(group, '仓库')
  initGit(repo, env)
  const game = directory(repo, 'demo', '游戏')
  writeFileSync(path.join(game, 'project.godot'), 'config_version=5\n')
  const plugin = directory(game, 'tools', '插件')
  writeFileSync(path.join(plugin, 'package.json'), '{}')
  call('enable-tree', tree)
  checkTree(detect(directory(repo, 'docs')), tree, repo)
  checkTree(detect(directory(game, 'scenes')), tree, game)
  checkTree(detect(directory(plugin, 'src')), tree, plugin)
  // A shared Git common directory must not collapse separately marked projects.
  const tags = [repo, game, plugin].map(root => call('context', '--root', root).project.tag)
  assert.equal(new Set(tags).size, 3)
  const plain = directory(group, '普通项目')
  const deep = directory(plain, 'data')
  checkTree(detect(deep), tree, group)
  call('enable-tree', group)
  checkTree(detect(deep), group, plain)
  call('disable-tree', group)
  checkTree(detect(deep), tree, group)
})

test('排除覆盖项目、后代和已有本地入口，恢复不影响相邻项目，停止托管后仍保留本地入口', t => {
  const { tree, file, call, detect, reject } = fixture(t)
  const project = directory(tree, 'app')
  const sibling = directory(tree, 'app-tools')
  const nested = directory(project, 'sub', 'module')
  writeFileSync(path.join(nested, 'package.json'), '{}')
  call('enable', project, '--single')
  const local = path.join(project, 'AGENTS.md')
  const original = readFileSync(local)
  assert.equal(detect(project).source, 'local')
  call('enable-tree', tree)
  checkTree(detect(project), tree, project)
  call('exclude', project)
  call('enable-tree', tree)
  assert.deepEqual(call('trees').roots, [{ root: tree, exclusions: [project] }])
  for (const target of [project, nested, directory(nested, 'new')]) {
    const result = detect(target)
    assert.equal(result.enabled, false)
    assert.equal(result.source, 'excluded')
    assert.equal(result.treeRoot, tree)
    assert.equal(result.excludedBy, project)
  }
  const skipped = call('context', '--root', nested)
  assert.equal(skipped.source, 'excluded')
  assert.deepEqual(skipped.requests, [])
  reject(/排除/, 'start', '不应取得写入权', '--root', nested, '--actor', 'skipped')
  checkTree(detect(sibling), tree, sibling)
  call('include', project)
  checkTree(detect(project), tree, project)
  checkTree(detect(nested), tree, nested)
  assert.deepEqual(call('trees').roots, [{ root: tree, exclusions: [] }])
  call('disable-tree', tree)
  assert.equal(existsSync(file), false)
  assert.deepEqual(readFileSync(local), original)
  const restored = detect(project)
  assert.equal(restored.enabled, true)
  assert.equal(restored.source, 'local')
  assert.equal(restored.treeRoot, null)
  assert.equal(detect(sibling).enabled, false)
})

test('重复启用不叠加全局入口，最后一个托管根移除后逐字节还原原有全局指令', t => {
  const { tree, file, call } = fixture(t)
  const original = Buffer.from('\uFEFF# 我的全局规则\r\n保留空行与空格  \r\n\r\n末行没有换行')
  writeFileSync(file, original)
  const other = directory(tree + '-other')
  function checkInstructions(...roots) {
    const bytes = readFileSync(file)
    assert.deepEqual(bytes.subarray(0, original.length), original)
    const text = bytes.toString()
    assert.equal(text.match(/dynamic-dev detect/g)?.length, 1)
    for (const root of [tree, other]) {
      assert.equal(text.includes(JSON.stringify(root.replaceAll('\\', '/'))), roots.includes(root))
    }
    return bytes
  }
  assert.equal(call('enable-tree', tree).changed, true)
  const installed = checkInstructions(tree)
  assert.equal(call('enable-tree', tree).changed, false)
  const listing = call('trees')
  assert.equal(listing.instructionFile, file)
  assert.equal(listing.globalReady, true)
  assert.deepEqual(listing.roots, [{ root: tree, exclusions: [] }])
  assert.deepEqual(readFileSync(file), installed)
  call('enable-tree', other)
  checkInstructions(tree, other)
  call('disable-tree', tree)
  checkInstructions(other)
  assert.deepEqual(call('trees').roots, [{ root: other, exclusions: [] }])
  call('disable-tree', other)
  assert.deepEqual(readFileSync(file), original)
  assert.deepEqual(call('trees').roots, [])
})

test('启用中的 AGENTS.override.md 优先，普通全局指令不被改写', t => {
  const { tree, file, call } = fixture(t)
  const override = path.join(path.dirname(file), 'AGENTS.override.md')
  writeFileSync(file, '常规指令')
  writeFileSync(override, '当前指令')
  call('enable-tree', tree)
  assert.equal(call('trees').instructionFile, override)
  assert.match(readFileSync(override, 'utf8'), /dynamic-dev detect/)
  assert.equal(readFileSync(file, 'utf8'), '常规指令')
  call('disable-tree', tree)
  assert.equal(readFileSync(override, 'utf8'), '当前指令')
  assert.equal(readFileSync(file, 'utf8'), '常规指令')
})

test('全局入口被手工修改时保留改动和托管记录，恢复入口后保留原有空文件', t => {
  const { tree, file, call, reject, detect } = fixture(t)
  writeFileSync(file, '')
  call('enable-tree', tree)
  const installed = readFileSync(file, 'utf8')
  const custom = installed.replace('dynamic-dev detect', '手工定制的检查')
  assert.notEqual(custom, installed)
  writeFileSync(file, custom)
  assert.equal(call('trees').globalReady, false)
  reject(/编辑/, 'disable-tree', tree)
  assert.equal(readFileSync(file, 'utf8'), custom)
  writeFileSync(file, installed)
  checkTree(detect(tree), tree, tree)
  call('disable-tree', tree)
  assert.equal(readFileSync(file, 'utf8'), '')
})

test('全局指令编码无法安全处理时取消登记并保留全部原始字节', t => {
  const { tree, file, call, reject } = fixture(t)
  const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x00])
  writeFileSync(file, bytes)
  reject(/UTF-8/, 'enable-tree', tree)
  assert.deepEqual(readFileSync(file), bytes)
  assert.deepEqual(call('trees').roots, [])
})

test('从子项目首次登记时，共用上层 Git 仓库的兄弟项目仍独立', t => {
  const { tree, call, env } = fixture(t)
  initGit(tree, env)
  call('enable-tree', tree)
  const context = name => call('context', '--root', directory(tree, name), '--project-id', 'shared').project
  const a = context('a')
  const b = context('b')
  assert.notEqual(a.tag, b.tag)
  assert.equal(context('a').tag, a.tag)
  assert.equal(context('b').tag, b.tag)
})

test('同一 T3 登记下兄弟项目可并行写入，普通子目录共用标签、概况与排队顺序', t => {
  const { tree, call, reject } = fixture(t)
  const a = directory(tree, 'a')
  const deep = directory(a, 'src', 'internal')
  const b = directory(tree, 'b')
  call('enable-tree', tree)
  const at = (root, ...args) => call(...args, '--root', root, '--project-id', 'shared-parent')
  const parent = at(tree, 'context').project
  const first = at(deep, 'context').project
  const second = at(b, 'context').project
  assert.equal(first.root, a)
  assert.equal(second.root, b)
  assert.equal(new Set([parent.tag, first.tag, second.tag]).size, 3)
  at(deep, 'overview', '只属于 a 的概况')
  const same = at(a, 'context').project
  assert.equal(same.tag, first.tag)
  assert.equal(same.overview, '只属于 a 的概况')
  assert.equal(at(b, 'context').project.overview, '')
  const one = at(deep, 'start', '更新', '--actor', 'one')
  const waiting = at(a, 'start', '复查', '--actor', 'two')
  const independent = at(b, 'start', '更新', '--actor', 'three')
  assert.equal(one.state, 'active')
  assert.equal(waiting.state, 'queued')
  assert.equal(independent.state, 'active')
  reject(/未结束/, 'exclude', a)
  reject(/未结束/, 'disable-tree', tree)
  assert.deepEqual(at(deep, 'queue').map(job => job.id), [one.id, waiting.id])
  assert.deepEqual(at(b, 'queue').map(job => job.id), [independent.id])
})
