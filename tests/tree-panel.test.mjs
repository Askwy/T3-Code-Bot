import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { board } from '../src/board.mjs'
import { snapshot } from '../src/panel.mjs'
import { configure, identify } from '../src/projects.mjs'
import { start } from '../src/queue.mjs'
import { openStore } from '../src/store.mjs'
import { setExclusion, setTree } from '../src/trees.mjs'

function fixture(t) {
  const base = realpathSync.native(tmpdir())
  const temp = mkdtempSync(path.join(base, 'tree-panel-'))
  const db = openStore(':memory:')
  t.after(() => {
    db.close()
    assert.equal(path.dirname(realpathSync.native(temp)), base)
    assert.equal(realpathSync.native(temp), temp)
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
  })
  const directory = (...parts) => {
    const root = path.resolve(temp, ...parts)
    mkdirSync(root, { recursive: true })
    return realpathSync.native(root)
  }
  const tree = directory('父目录 工作区')
  setTree(db, tree, true, { configDir: directory('config') })
  function register(root, projectId, separate = false) {
    const identity = projectId ? JSON.stringify(['env', projectId]) : null
    return identify(db, { root, identity, repository: null }, { exact: true, separate }).tag
  }
  return { db, tree, directory, register }
}

function saved(data) {
  return JSON.parse(snapshot(data).match(/id="initial">([\s\S]+?)<\/script>/)[1]).data
}

test('新子项目可直接查看和导出空面板，读取不登记项目，首次登记后自动切换', t => {
  const { db, tree, directory, register } = fixture(t)
  const parent = register(tree, 'parent')
  start(db, parent, 'owner', { goal: '父项目的工作' }, [tree])
  const child = directory(tree, '新项目')
  const root = directory(child, 'src')
  const query = { root, projectId: 'parent', exportOnly: true }
  const { data, links } = board(db, query)
  assert.equal(data.entry, 'enabled')
  assert.equal(data.entrySource, 'tree')
  assert.equal(data.projects.find(p => p.id === data.selected).path, child)
  assert.deepEqual(data.tasks, [])
  assert.deepEqual(links, [])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 1)
  const exported = saved(data)
  assert.deepEqual(exported.projects, [{ id: data.selected, name: '新项目' }])
  assert.doesNotMatch(JSON.stringify(exported), /父项目的工作|父目录 工作区|tree-panel-/)

  const tag = register(child)
  assert.equal(board(db, { ...query, selected: data.selected }).data.selected, tag)
})

test('托管项目按路径优先定位，显式切换和同目录多标签仍按选择区分', t => {
  const { db, tree, directory, register } = fixture(t)
  const child = directory(tree, '子项目')
  const other = directory(tree, '相邻项目')
  const tag = register(child, 'child')
  const sibling = register(other, 'sibling')
  start(db, tag, 'a', { goal: '子项目的工作' }, [child])
  start(db, sibling, 'b', { goal: '相邻项目的工作' }, [other])
  const query = { root: directory(child, 'src'), projectId: 'sibling', exportOnly: true }
  const { data, links } = board(db, query)
  assert.equal(data.selected, tag)
  assert.deepEqual(links.map(link => link.projectId), ['child'])
  assert.deepEqual(saved(data).tasks.map(job => job.goal), ['子项目的工作'])
  assert.doesNotMatch(JSON.stringify(saved(data)), /相邻项目/)
  const switched = board(db, { ...query, selected: sibling }).data
  assert.deepEqual(switched.tasks.map(job => job.goal), ['相邻项目的工作'])
  const second = register(child, 'another', true)
  assert.throws(() => board(db, query), /无法确定/)
  assert.equal(board(db, { ...query, projectId: 'another' }).data.selected, second)
})

test('深层排除目录不显示上级项目的任务，切换到单独接入的项目会更新状态', t => {
  const { db, tree, directory, register } = fixture(t)
  const child = directory(tree, '项目')
  const excluded = directory(child, '临时')
  const local = directory('单独项目')
  configure(local, true)
  const localTag = register(local)
  const tag = register(child, 'child')
  setExclusion(db, excluded, true)
  start(db, tag, 'a', { goal: '上级项目的工作' }, [child])
  const query = { root: directory(excluded, '草稿'), projectId: 'child' }
  const { data } = board(db, query)
  assert.equal(data.entrySource, 'excluded')
  assert.notEqual(data.entry, 'enabled')
  assert.deepEqual(saved(data).tasks, [])
  const switched = board(db, { ...query, selected: localTag }).data
  assert.equal(switched.entry, 'enabled')
  assert.equal(switched.entrySource, 'local')
  assert.equal(board(db, { ...query, selected: data.selected }).data.entrySource, 'excluded')
})

test('单独接入的项目仍可从另一工作目录按同一个 T3 项目 ID 查看', t => {
  const { db, directory, register } = fixture(t)
  const primary = directory('项目原目录')
  const checkout = directory('另一工作目录')
  configure(primary, true)
  configure(checkout, true)
  const tag = register(primary, 'standalone')
  start(db, tag, 'owner', { goal: '原项目的工作' }, [primary])
  const { data } = board(db, { root: checkout, projectId: 'standalone', exportOnly: true })
  assert.equal(data.entrySource, 'local')
  assert.equal(data.selected, tag)
  assert.deepEqual(saved(data).tasks.map(job => job.goal), ['原项目的工作'])
})
